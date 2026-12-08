import assert from "node:assert/strict";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import worker from "../dist/server/index.js";
import { checkStarterKit, KIT_POLICY, starterKitReviewApproved, starterKitTemplates } from "../worker/starter-kit.js";

function sqlite() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0000_commission", "0001_live_previews", "0002_staff_visibility", "0003_order_commission_rule", "0004_unified_commission_ledger", "0005_invoice_accrual_only", "0006_monthly_ci_refresh", "0007_accounts", "0008_sales_staff_scope", "0009_month_end_fx"]) {
    db.exec(readFileSync(`drizzle/${file}.sql`, "utf8"));
  }
  return {
    prepare(sql) {
      const query = db.prepare(sql);
      return {bind(...args) { return {
        all() { return {results: query.all(...args)}; },
        first() { return query.get(...args); },
        run() { return {meta: query.run(...args)}; },
      }; }};
    },
    async batch(commands) {
      db.exec("BEGIN");
      try { const results = commands.map(command => command.run()); db.exec("COMMIT"); return results; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
}

const ms = (month, day = 1) => Date.UTC(2026, month - 1, day, 12);
const origin = "https://unit.invalid";
const ownerEmail = "owner@example.test";
const ownerPassword = "test-admin-passphrase";
function accountEnvironment() {
  const pepper = "test-only-password-pepper";
  const salt = Buffer.alloc(16, 42);
  const key = createHmac("sha256", pepper).update(ownerPassword).digest();
  const hash = pbkdf2Sync(key, salt, 100_000, 32, "sha256");
  return {DB: sqlite(), APP_ADMIN_EMAIL: ownerEmail, APP_PASSWORD_PEPPER: pepper, APP_ADMIN_PASSWORD_HASH: salt.toString("hex") + "." + hash.toString("hex")};
}
const signIn = (env, email, password) => worker.fetch(new Request(origin + "/api/auth/login", {
  method: "POST", headers: {Origin: origin}, body: JSON.stringify({email, password}),
}), env);

test("系统账号登录、后台鉴权、权限限制及账号停用", async () => {
  const env = accountEnvironment();
  const guestPage = await worker.fetch(new Request(origin + "/#rules"), env);
  assert.match(await guestPage.text(), /登录佣金系统/);
  const guestApi = await worker.fetch(new Request(origin + "/api/finance/overview",
    {headers: {"oai-authenticated-user-id": "old-sites-identity"}}), env);
  assert.equal(guestApi.status, 401);
    assert.equal((await worker.fetch(new Request(origin + "/api/finance/credit-notes"), env)).status, 401);
  assert.equal((await signIn(env, ownerEmail, "not-the-right-password")).status, 401);
  const admin = await signIn(env, ownerEmail, ownerPassword);
  assert.equal(admin.status, 200);
  assert.match(admin.headers.get("Set-Cookie"), /Secure; HttpOnly; SameSite=Lax/);
  const adminCookie = admin.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await admin.json()).user.role, "admin");
  const financeEmail = "finance@example.test", financePassword = "test-finance-passphrase";
  const update = body => worker.fetch(new Request(origin + "/api/admin/accounts", {method: "POST",
    headers: {Cookie: adminCookie, Origin: origin}, body: JSON.stringify(body)}), env);
  assert.equal((await update({email: financeEmail, role: "finance", password: financePassword})).status, 200);
  const finance = await signIn(env, financeEmail, financePassword);
  assert.equal(finance.status, 200);
  const financeCookie = finance.headers.get("Set-Cookie").split(";")[0];
  const get = (path, cookie) => worker.fetch(new Request(origin + path, {headers: {Cookie: cookie}}), env);
  assert.equal((await get("/api/finance/rules/kits", financeCookie)).status, 200);
  for (const route of ["/api/admin/accounts", "/api/admin/logs", "/api/finance/audit", "/api/admin/month-end-quotes?period=2026-11"]) {
    assert.equal((await get(route, financeCookie)).status, 403);
    assert.equal((await get(route, adminCookie)).status, 200);
  }
  assert.equal((await update({email: ownerEmail, enabled: false})).status, 400);
  assert.equal((await update({email: financeEmail, enabled: false})).status, 200);
  assert.equal((await get("/api/auth/session", financeCookie)).status, 401);
  const logs = await (await get("/api/admin/logs", adminCookie)).text();
  assert.match(logs, /account_change/);
  assert.doesNotMatch(logs, /passphrase|password_hash/);
  const loggedOut = await worker.fetch(new Request(origin + "/api/auth/logout", {method: "POST", headers: {Cookie: adminCookie}}), env);
  assert.equal(loggedOut.status, 200);
  assert.equal((await get("/api/auth/session", adminCookie)).status, 401);
});
test("组合筛选和联想作用于完整列表，退款金额按整张信用单匹配", async () => {
  const env = accountEnvironment(), period = "2026-11", timestamp = ms(11, 2);
  const admin = await signIn(env, ownerEmail, ownerPassword);
  const cookie = admin.headers.get("Set-Cookie").split(";")[0];
  const request = (route, filters = {}, page = 1, extra = {}) => {
    const params = new URLSearchParams({period, filters: JSON.stringify(filters), page, ...extra});
    return worker.fetch(new Request(origin + route + "?" + params, {headers: {Cookie: cookie}}), env);
  };
  const get = async (...args) => {
    const result = await request(...args);
    const data = await result.json();
    assert.equal(result.status, 200, JSON.stringify(data));
    return data;
  };
  const suggest = (route, field, term = "", filters = {}) => get(route, filters, 2, {option_field: field, option_q: term});
  env.DB.prepare("INSERT INTO invoice_refresh(period,refreshed_at,completed_policy_version) VALUES(?,?,7)").bind(period,timestamp).run();
  const entry = env.DB.prepare(`INSERT INTO invoice_commission_entry
    (entry_id,entry_kind,period,occurred_at,source_id,commission_id,order_id,ci_no,staff_id,staff_name,currency,
      base_amount,rate,commission_amount,issues,data,updated_at)
    VALUES(?,?,?,?,'source','ledger',?,?,'sales','测试销售','EUR',1234.56,.1,?,?,?,?)`);
  const log = env.DB.prepare("INSERT INTO system_event(created_at,action,actor,target,result) VALUES(?,'manual_sync','测试人员',?,?)");
  const audit = env.DB.prepare("INSERT INTO audit(created_at,entity_type,action,actor,entity_id,detail) VALUES(?,'staff','upsert','测试人员',?,?)");
  const addRefund = (id, index, occurred, base, commission) => {
    entry.bind(id,"refund",period,occurred,"ORDER-" + index,"CI-0",commission,"[]",
      JSON.stringify({credit_note_id: "note-" + index, cn_no: "CN-" + index, original_ci_entry_id: "ci-0",
        refund_amount: base, fx: {original_currency: "USD"}}),occurred).run();
  };
  const nov3 = Date.UTC(2026, 10, 2, 16), nov4 = Date.UTC(2026, 10, 3, 16);
  const boundaries = [nov3, nov4 - 1, nov4];
  for (let index = 0; index < 56; index++) {
    const occurred = boundaries[index - 53] ?? timestamp + index * 1000;
    const marker = index < 2 ? "特殊" : "一般", shippedAt = index === 53 ? occurred / 1000 : occurred;
    entry.bind("ci-" + index,"ci",period,occurred,"ORDER-" + index,"CI-" + index,123.456,JSON.stringify([marker + "异常"]),
      JSON.stringify({store_name: marker + "门店", shipped_at: shippedAt}),occurred).run();
    addRefund("cn-" + index, index, occurred, index ? 50 : 1200, -20);
    log.bind(occurred,marker,index ? "error" : "success").run();
    audit.bind(occurred,marker,JSON.stringify({index, note: index ? "普通" : "指定备注"})).run();
  }
  addRefund("cn-0-extra", 0, timestamp, 34.56, -3);

  const accruals = "/api/finance/accruals", refunds = "/api/finance/credit-notes", exceptions = "/api/finance/exceptions";
  assert.ok((await get(accruals)).items.every(row => row.ci_no !== "CI-1"));
  const matches = await get(accruals, {store: "特殊", staff: "测试销售", currency: "eur", base_amount: "1,234.56", rate: "10%", shipped_at: "2026/11/2"}, 2);
  assert.deepEqual([matches.page, matches.pages, matches.total], [1, 1, 2]);
  assert.deepEqual(matches.items.map(row => row.entry_id), ["ci-1", "ci-0"]);
  assert.equal((await get(accruals, {store: "特殊", currency: "USD"})).total, 0);
  assert.equal((await get(exceptions, {issues: "特殊异常", order: "ORDER-1", occurred_at: "2026-11-02"})).items[0].entry_id, "ci-1");
  assert.deepEqual(await suggest(accruals, "store", "特", {store: {exact: "一般门店"}, currency: {exact: "EUR"}}),
    {options: ["特殊门店"], more: false});
  assert.deepEqual((await suggest(accruals, "document", "CI-1", {store: {exact: "特殊门店"}})).options, ["CI-1"]);
  assert.equal((await suggest(accruals, "document")).more, true);
  assert.equal((await get(accruals, {document: {exact: "CI-1"}, occurred_at: {exact: "2026-11-02"}})).total, 1);
  assert.deepEqual((await suggest(exceptions, "issues", "特殊")).options, ["特殊异常"]);
  assert.equal((await get(exceptions, {issues: {exact: "特殊异常"}})).total, 2);

  assert.ok((await get(refunds)).items.every(note => note.credit_note_no !== "CN-0"));
  const notes = await get(refunds, {refund_amount: "1,234.56 usd", commission_amount: "-23 EUR", match: "全部匹配", status: "已冲减"}, 2);
  assert.deepEqual([notes.page, notes.total, notes.items[0]?.lines.length], [1, 1, 2]);
  assert.equal((await get(refunds, {document: "CN-0", occurred_at: "2026-11-02", period})).items[0].credit_note_no, "CN-0");
  assert.equal((await get(refunds, {refund_amount: "1200", commission_amount: "-3 EUR"})).total, 0);
  assert.deepEqual((await suggest(refunds, "refund_amount", "1,234", {match: {exact: "全部匹配"}})).options, ["1234.56 USD"]);
  assert.deepEqual((await suggest(refunds, "match")).options, ["全部匹配"]);
  assert.equal((await get(refunds, {refund_amount: {exact: "1234.56 USD"}, status: {exact: "已冲减"}})).total, 1);

  const audits = await get("/api/finance/audit", {action: "人员费率", target: "特殊", result: "指定备注"});
  assert.deepEqual(audits.items.map(row => JSON.parse(row.detail).index), [0]);
  assert.equal(audits.has_more, false);
  const logs = await get("/api/admin/logs", {action: "手动同步", result: "成功", actor: "测试人员", time: "2026-11-02"});
  assert.deepEqual(logs.items.map(row => row.target), ["特殊"]);
  assert.equal(logs.has_more, false);
  assert.deepEqual((await suggest("/api/finance/audit", "result", "备注")).options, ["指定备注"]);
  assert.equal((await get("/api/finance/audit", {result: {exact: "指定备注"}})).items.length, 1);
  assert.deepEqual((await suggest("/api/admin/logs", "result", "", {target: {exact: "特殊"}})).options, ["失败", "成功"]);

  const dateRange = {from: "2026-11-02", to: "2026-11-03"};
  const lastPage = await get(accruals, {shipped_at: dateRange, currency: {exact: "EUR"}}, 3);
  assert.deepEqual([lastPage.total, lastPage.pages, lastPage.page], [55, 3, 3]);
  assert.ok(lastPage.items.some(row => row.entry_id === "ci-0"));
  const endDay = {from: "2026-11-03", to: "2026-11-03"};
  assert.deepEqual((await get(accruals, {shipped_at: endDay})).items.map(row => row.entry_id), ["ci-54", "ci-53"]);
  assert.deepEqual((await get(exceptions, {occurred_at: endDay, issues: {exact: "一般异常"}})).items.map(row => row.entry_id), ["ci-54", "ci-53"]);
  assert.deepEqual((await get(refunds, {occurred_at: {from: "2026-11-03"}})).items.map(note => note.credit_note_no), ["CN-55", "CN-54", "CN-53"]);
  assert.equal((await get(refunds, {occurred_at: {to: "2026-11-03"}})).total, 55);
  assert.deepEqual((await get("/api/finance/audit", {time: endDay})).items.map(row => JSON.parse(row.detail).index), [54, 53]);
  assert.equal((await get("/api/admin/logs", {time: endDay})).items.length, 2);
  assert.deepEqual((await suggest(accruals, "store", "", {shipped_at: endDay})).options, ["一般门店"]);
  assert.equal((await request(accruals, {shipped_at: {from: "2026-11-04", to: "2026-11-03"}})).status, 400);
  assert.equal((await request(accruals, {shipped_at: {from: "2026-02-30"}})).status, 400);
  assert.equal((await request(accruals, {staff: {from: "2026-11-01"}})).status, 400);
});

const ref = _id => ({_id});
const output = data => Response.json({code: 0, data});
const readValue = value => value && typeof value === "object" && !Array.isArray(value) ? value._id : value;

function fixture() {
  const data = {
    order: [
      {_id: "first", name: "SO-FIRST", customer: ref("c1"), order_type: "option_regular", financial_status_1: "pending", created_time: ms(10, 15)},
      {_id: "reorder", name: "SO-REORDER", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 2)},
      {_id: "missing-staff", name: "SO-NO-STAFF", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 3)},
      {_id: "multi", name: "SO-MULTI", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 6)},
      {_id: "ce", name: "SO-CE", customer: ref("c1"), customer_type: "option_d714f6578e5", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 4)},
      {_id: "other", name: "SO-OTHER", customer: ref("c1"), customer_type: "other", order_type: "option_regular", created_time: ms(11, 5)},
      {_id: "no-ci", name: "SO-NO-CI", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 5)},
    ],
    order_details: [], sales_staff: [{_id: "s1", sales_agent: "测试销售", status: "active"}], customer: [{_id: "c1", client_name: "测试门店", sales_consultant: ref("s1")}, {_id: "not-assigned", client_name: "待确认门店"}],
    commercial_invoice: [], commercial_invoice_item: [], order_fulfillment_line: [],
    after_sales_order: [
      {_id: "as1", as_id: "AS1", order: ref("reorder"), refund_status: "refunded", currency_code: "USD"},
      {_id: "as2", as_id: "AS2", order: ref("no-ci"), refund_status: "refunded", currency_code: "USD"},
      {_id: "as-ce", order: ref("ce"), refund_status: "refunded", currency_code: "USD"},
    ],
    credit_note: [
      {_id: "cn1", cn_no: "CN-USED", order_no: [ref("reorder")], status: "used", currency_code: "USD", _createdAt: ms(12, 5)},
      {_id: "cn2", cn_no: "CN-NO-CI", order_no: [ref("no-ci")], status: "active", currency_code: "USD", _createdAt: ms(12, 6)},
      {_id: "cn-ce", order_no: [ref("ce")], status: "used", currency_code: "SGD", _createdAt: ms(12, 6)},
    ],
    refund_details: [
      {_id: "rd1", order_no: ref("reorder"), lookup_1e244ada11f: ref("cn1"), sku: "10110031", description: "旧编码镜框", qty: 1, unit_price: 100.70, refund_amount: 100.70, _createdAt: ms(12, 5)},
      {_id: "rd2", order_no: ref("no-ci"), lookup_1e244ada11f: ref("cn2"), sku: "10110022", description: "无原CI", qty: 1, unit_price: 50, refund_amount: 50, _createdAt: ms(12, 6)},
      {_id: "rd-ce", order_no: ref("ce"), lookup_1e244ada11f: ref("cn-ce"), sku: "S200M1XNAH", qty: 1, refund_amount: 60},
    ],
  };
  const {brochure, templates} = starterKitTemplates();
  const kit = {...templates["4+6"], [brochure.skus[0]]: brochure.quantity};
  let index = 0;
  for (const [sku, qty] of Object.entries(kit)) {
    if (!qty) continue;
    const id = `kit-line-${index++}`;
    data.order_details.push({_id: id, order: ref("first"), lineitem_sku: sku, lineitem_title: `首包 ${sku}`, lineitem_quantity: qty, sales_consultant: ref("s1")});
  }
  for (const [id, sku, staff] of [["re-line-1", "S200M1XNAH", "s1"], ["re-line-2", "B210M17XXX", "s1"], ["re-line-3", "S200M1XNAH", null], ["ce-line", "S200M1XNAH", "s1"], ["no-ci-line", "S200M1XNAH", "s1"]]) {
    const order = id.startsWith("re-line-3") ? "missing-staff" : id.startsWith("re-line") ? "reorder" : id.startsWith("ce") ? "ce" : "no-ci";
    data.order_details.push({_id: id, order: ref(order), lineitem_sku: sku, lineitem_title: `商品 ${sku}`, lineitem_quantity: 1, sales_consultant: staff ? ref(staff) : null});
  }
  data.order_details.push(
    {_id: "other-line", order: ref("other"), lineitem_sku: "S200M1XNAH", lineitem_quantity: 1},
    {_id: "multi-1", order: ref("multi"), lineitem_sku: "S200M1XNAH", lineitem_title: "已归属商品", lineitem_quantity: 1, sales_consultant: ref("s1")},
    {_id: "multi-2", order: ref("multi"), lineitem_sku: "B210M17XXX", lineitem_title: "缺销售商品", lineitem_quantity: 1, sales_consultant: null},
    {_id: "first-prism", order: ref("first"), lineitem_title: "Prism", lineitem_quantity: 1},
    {_id: "reorder-prism", order: ref("reorder"), lineitem_title: "Lens Prism", lineitem_quantity: 1},
    {_id: "numeric-prism", order: ref("reorder"), lineitem_sku: "88801234", lineitem_title: "Prism", lineitem_quantity: 1},
  );
  const addCI = (id, order, created, invoiceDate, lines) => {
    data.commercial_invoice.push({_id: id, ci_no: id.toUpperCase(), order: ref(order), customer: ref("c1"), type: "order", status: "pending", currency: "USD", _createdAt: created, invoice_date: invoiceDate,
      subtotal_amount: lines.reduce((sum, line) => sum + line.amount, 0)});
    lines.forEach((line, lineIndex) => {
      const key = `${id}-fulfillment-${lineIndex}`;
      data.commercial_invoice_item.push({_id: `${id}-item-${lineIndex}`, commercial_invoice: ref(id), order_detail: ref(line.orderLine),
        fulfillment_line: ref(key), quantity: line.qty || 1, unit_price: line.amount / (line.qty || 1), discount: 0, amount: line.amount});
      data.order_fulfillment_line.push({_id: key, commercial_invoice: ref(id), order: ref(order), order_detail: ref(line.orderLine), status: "successful",
        fulfilled_quantity: line.qty || 1, fulfilled_at: Math.max(created, invoiceDate)});
    });
  };
  const kitLines = data.order_details.filter(line => line.order._id === "first"), firstFrame = kitLines.find(line => line.lineitem_sku === "S200M1XNAH");
  addCI("ci-first-1", "first", ms(10, 31), ms(11, 5), [{orderLine: firstFrame._id, qty: 1, amount: 100}, {orderLine: "first-prism", amount: 25}]);
  addCI("ci-first-2", "first", ms(11, 8), ms(11, 8), kitLines.filter(line => line._id !== firstFrame._id && line._id !== "first-prism").map(line => ({orderLine: line._id, qty: line.lineitem_quantity, amount: 10})));
  addCI("ci-prism-only", "first", ms(11, 7), ms(11, 7), [{orderLine: "first-prism", amount: 25}]);
  addCI("ci-reorder", "reorder", ms(11, 10), ms(11, 10), [{orderLine: "re-line-1", amount: 289.75}, {orderLine: "re-line-2", amount: 100.70}, {orderLine: "reorder-prism", amount: 30}, {orderLine: "numeric-prism", amount: 40}]);
  data.commercial_invoice_item.find(line => line._id === "ci-reorder-item-2").amount = null;
  for (const id of ["ci-first-1-item-1", "ci-prism-only-item-0", "ci-reorder-item-2"]) {
    data.commercial_invoice_item.find(line => line._id === id).fulfillment_line = null;
  }
  data.refund_details.push(
    {_id: "rd-prism-title", lookup_1e244ada11f: ref("cn1"), description: "Lens Prism", qty: 1, refund_amount: 30},
    {_id: "rd-prism-sku", order_no: ref("reorder"), lookup_1e244ada11f: ref("cn1"), sku: "88801234", qty: 1, refund_amount: 40},
  );
  addCI("ci-missing-staff", "missing-staff", ms(11, 11), ms(11, 11), [{orderLine: "re-line-3", amount: 80}]);
  addCI("ci-multi", "multi", ms(11, 13), ms(11, 13), [{orderLine: "multi-1", amount: 50}, {orderLine: "multi-2", amount: 70}]);
  addCI("ci-ce", "ce", ms(11, 12), ms(11, 12), [{orderLine: "ce-line", amount: 60}]);
  Object.assign(data.commercial_invoice.find(ci => ci._id === "ci-ce"), {currency: "SGD"});
  addCI("ci-other", "other", ms(11, 14), ms(11, 14), [{orderLine: "other-line", amount: 90}]);
  addCI("ci-cancelled", "other", ms(11, 16), ms(11, 16), [{orderLine: "other-line", amount: 90}]);
  Object.assign(data.commercial_invoice.find(ci => ci._id === "ci-cancelled"), {status: "cancelled"});
  addCI("ci-after-sales", "other", ms(11, 17), ms(11, 17), [{orderLine: "other-line", amount: 90}]);
  data.commercial_invoice.find(ci => ci._id === "ci-after-sales").type = "after_sales";
  data.commercial_invoice.find(ci => ci._id === "ci-missing-staff").customer = ref("not-assigned");
  data.order_fulfillment_line.find(line => line._id === "ci-multi-fulfillment-1").fulfilled_at = null;
  for (let index = 0; index < 100; index++) {
    data.commercial_invoice.push({_id: "unlisted-ce-" + index, order: ref("ce"), customer: ref("unconfigured-store"),
      type: "order", _createdAt: ms(11, 9) + index, invoice_date: ms(11, 9) + index});
  }
  data.customer.push({_id: "unconfigured-store", client_name: "未配置", sales_consultant: ref("s-unconfigured")});
  addCI("ci-hidden", "reorder", ms(11, 21), ms(11, 21), [{orderLine: "re-line-1", amount: 10}]);
  data.commercial_invoice.find(ci => ci._id === "ci-hidden").customer = ref("unconfigured-store");
  data.commercial_invoice.push({_id: "ci-next-month", type: "order", _createdAt: ms(11, 22), invoice_date: Date.parse("2026-12-01T00:00:00+08:00")});
  return data;
}

function dummyFetch(example) {
  return async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, "manual");
    const endpoint = new URL(url), body = JSON.parse(options.body);
    if (endpoint.pathname.endsWith("/appToken")) return output({accessToken: "test-only-token", expireTime: Date.now() + 3600000});
    assert.equal(options.headers.Authorization, "test-only-token");
    const object = endpoint.pathname.split("/").at(-2);
    assert.ok(Object.hasOwn(example, object), object);
    if (object === "order") assert.ok(!body.select.some(field => ["financial_status_1", "paid_at"].includes(field)));
    let records = example[object].slice();
    if (body.filter) {
      const checks = body.filter.conditions.map(condition => {
        const path = JSON.parse(condition.left.settings).fieldPath, key = path[0].fieldApiName;
        const right = readValue(JSON.parse(condition.right.settings).data);
        return row => {
          const left = readValue(row[key]);
          if (condition.operator === "equals") return left === right;
          if (condition.operator === "hasAnyOf") return Array.isArray(left) && left.some(value => right.some(ref => ref._id === readValue(value)));
          if (condition.operator === "greaterThan") return left > right;
          if (condition.operator === "lessThan") return left < right;
          throw new Error(condition.operator);
        };
      });
      const tokens = body.filter.expression.match(/\d+|AND|OR|[()]/g);
      records = records.filter(row => {
        let position = 0;
        const term = () => {
          const token = tokens[position++];
          if (token !== "(") return checks[Number(token) - 1](row);
          const result = or(); assert.equal(tokens[position++], ")"); return result;
        };
        const and = () => { let value = term(); while (tokens[position] === "AND") { position++; const next = term(); value = value && next; } return value; };
        const or = () => { let value = and(); while (tokens[position] === "OR") { position++; const next = and(); value = value || next; } return value; };
        return or();
      });
    }
    if (body.order_by) records.sort((a, b) => {
      for (const column of body.order_by) {
        const left = a[column.field], right = b[column.field];
        if (left !== right) return (left < right ? -1 : 1) * (column.direction === "asc" ? 1 : -1);
      }
      return 0;
    });
    return output({items: records.slice(body.offset, body.offset + body.page_size).map(row => Object.fromEntries(body.select.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))), total: records.length});
  };
}

test("InvoiceInfo 发票月计提、历史费率、退款冲减和四页交付形成闭环", async t => {
  let now = ms(11, 14);
  t.mock.method(Date, "now", () => now);
  const example = fixture(), originalFetch = globalThis.fetch;
  globalThis.fetch = dummyFetch(example);
  const env = {...accountEnvironment(), CRM_CLIENT_ID: "only-test-id", CRM_CLIENT_SECRET: "only-test-secret", CRM_NAMESPACE: "package_test1__c"};
  let cookie;
  const authenticate = async () => {
    const signedIn = await signIn(env, ownerEmail, ownerPassword);
    assert.equal(signedIn.status, 200);
    cookie = signedIn.headers.get("Set-Cookie").split(";")[0];
  };
  await authenticate();
  const call = async (path, body) => {
    const response = await worker.fetch(new Request(`https://unit.invalid${path}`, {method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: {Cookie: cookie, ...(body ? {Origin: origin} : {})}}), env);
    return {response, data: await response.json()};
  };
  const get = async (path, body) => {
    const {response, data} = await call(path, body);
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const refresh = async (period, force = false) => {
    let state;
    for (let pass = 0; pass < 5; pass++) {
      state = await get("/api/finance/refresh", {period, force: force && pass === 0});
      if (!state.stale) return state;
    }
    assert.fail(`月份未就绪 ${period}: ${JSON.stringify(state)}`);
  };
  try {
    const unauthenticated = await worker.fetch(new Request("https://unit.invalid/api/health"), env);
    assert.equal(unauthenticated.status, 401, "API 必须要求系统会话");
    const health = await worker.fetch(new Request("https://unit.invalid/healthz"), env);
    assert.equal(health.status, 200);
    const crossOrigin = await worker.fetch(new Request("https://unit.invalid/api/finance/refresh", {method: "POST", body: JSON.stringify({period: "2026-11"}),
      headers: {Cookie: cookie, Origin: "https://attacker.invalid"}}), env);
    assert.equal(crossOrigin.status, 403, "写操作拒绝跨站来源");
    const htmlResponse = await worker.fetch(new Request("https://unit.invalid/", {headers: {Cookie: cookie}}), env);
    const html = await htmlResponse.text();
    assert.match(htmlResponse.headers.get("Content-Security-Policy"), /object-src 'none'/);
    assert.match(html, /data-accrual-view="refunds"[^>]*>退款与冲减/);
    for (const label of ["总览", "发票佣金计提", "异常中心", "销售与 SKU 规则"]) assert.match(html, new RegExp(label));
    assert.match(html, /id="btnRefresh"[^>]*>.*刷新数据<\/button>/);
    assert.doesNotMatch(html, /data-tab="settlements"|data-tab="orders"|汇率管理/);
    const invalidCurrency = await call("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .10, reorder_rate: .10, signing_fee: 500,
      signing_fee_currency: "SGD"});
    assert.equal(invalidCurrency.response.status, 400);
    assert.match(invalidCurrency.data.error, /EUR 或 USD/);
    await get("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .10, reorder_rate: .10, signing_fee: 500,
      signing_fee_currency: "EUR", effective_from: "2020-01-01", note: "测试费率"});

    now = ms(12, 14);
    await authenticate();
    assert.equal((await get("/api/finance/meta")).default_period, "2026-11");
    assert.equal((await get("/api/finance/overview")).refreshed.ready, false);
    const originBlocked = await worker.fetch(new Request("https://unit.invalid/internal/finance-sync", {
      method: "POST", headers: {Origin: "https://unknown.test"},
    }), env);
    assert.equal(originBlocked.status, 403);
    const scheduled = await worker.fetch(new Request("https://unit.invalid/internal/finance-sync", {method: "POST"}), env);
    assert.equal(scheduled.status, 200);
    const partial = await scheduled.json();
    assert.equal(partial.period, "2026-11");
    assert.equal(partial.done, false);
    assert.equal(partial.ready, false);
    assert.equal(partial.scanned, 100);
    const preview = await get("/api/finance/accruals?period=2026-11");
    assert.equal(preview.refreshed.preview, true);
    assert.equal(preview.items[0].provisional, 1, "首次读取时显示明确标记的阶段数据");
    assert.equal((await get("/api/finance/overview?period=2026-11")).ci_count, 2);
    const earlyExport = await worker.fetch(new Request("https://unit.invalid/api/finance/export?period=2026-11",
      {headers: {Cookie: cookie}}), env);
    assert.equal(earlyExport.status, 409);
    env.DB.prepare("UPDATE invoice_refresh SET run_policy_version=0 WHERE period='2026-11'").bind().run();
    const restarted = await get("/api/finance/refresh", {period: "2026-11"});
    assert.equal(restarted.scanned, 100, "旧口径的未完成批次从月初重算");
    await refresh("2026-11");
    env.DB.prepare("UPDATE invoice_refresh SET completed_policy_version=2 WHERE period='2026-11'").bind().run();
    env.DB.prepare("UPDATE invoice_commission_entry SET period='2026-10',occurred_at=? WHERE ci_id='ci-first-1'").bind(ms(10, 31)).run();
    const priorScope = await get("/api/finance/status?period=2026-11");
    assert.equal(priorScope.ready, true);
    assert.equal(priorScope.invoice_scope_stale, true);
    assert.equal(priorScope.settlement_stale, false);
    await refresh("2026-11");
    const moved = env.DB.prepare("SELECT period,occurred_at FROM invoice_commission_entry WHERE ci_id='ci-first-1'").bind().all().results;
    assert.deepEqual(moved.map(row => ({...row})), [{period: "2026-11", occurred_at: ms(11, 5)}], "重算移动旧月份的记录，保留唯一计提");
    env.DB.prepare(`UPDATE invoice_commission_entry SET currency='SGD' WHERE ci_id='ci-ce'`).bind().run();
    env.DB.prepare("UPDATE invoice_refresh SET completed_policy_version=0 WHERE period='2026-11'").bind().run();
    const oldMonth = await get("/api/finance/overview?period=2026-11");
    assert.equal(oldMonth.refreshed.stale, true, "已完成的旧口径月份也要重算");
    assert.equal(oldMonth.refreshed.ready, false);
    assert.deepEqual(oldMonth.totals, [], "旧 SGD 原币台账不可出现在结算汇总");
    assert.equal((await get("/api/finance/accruals?period=2026-11")).total, 0);
    assert.deepEqual((await get("/api/finance/trend?period=2026-11")).months.at(-1).totals, []);
    const step = await get("/api/finance/refresh", {period: "2026-11"});
    assert.equal(step.preview, true);
    assert.ok((await get("/api/finance/overview?period=2026-11")).totals.every(row => row.currency === "EUR"));
    await refresh("2026-11");
    env.DB.prepare(`UPDATE invoice_commission_entry SET data=json_remove(data,'$.kit_policy'),
      issues='["首包配置待复核"]', signing_fee=NULL WHERE period='2026-11' AND order_kind='first'`).bind().run();
    assert.equal((await get("/api/finance/status?period=2026-11")).stale, true);
    await refresh("2026-11");
    now += 11 * 60_000;
    assert.equal((await get("/api/finance/status?period=2026-11")).stale, false, "查看页面不会因月度快照满十分钟而重抓 CRM");
    now -= 11 * 60_000;
    const novemberOverview = await get("/api/finance/overview?period=2026-11");
    assert.equal(novemberOverview.ci_count, 5, "已配置销售的有效 CI 参与计提");
    const eur = novemberOverview.staff.find(row => row.currency === "EUR");
    assert.equal(eur.ci_count, 6);
    assert.equal(eur.order_count, 5);
    assert.equal(eur.signing_fee, 500);
    const november = await get("/api/finance/accruals?period=2026-11");
    const first1 = november.items.find(row => row.ci_id === "ci-first-1"), first2 = november.items.find(row => row.ci_id === "ci-first-2");
    const reorder = november.items.find(row => row.ci_id === "ci-reorder"), missingStaff = november.items.find(row => row.ci_id === "ci-missing-staff");
    assert.equal(first1.period, "2026-11");
    assert.equal(first1.occurred_at, ms(11, 5));
    assert.equal(first1.data.source_created_at, ms(10, 31));
    const converted = value => Number((value * 670.8 / 730.6).toFixed(6));
    assert.equal(first1.commission_amount, converted(10), JSON.stringify(first1));
    assert.equal(first1.currency, "EUR");
    assert.equal(first1.data.fx.original_currency, "USD");
    assert.equal(first1.data.fx.quote_date, "2026-11-30");
    assert.equal(first1.signing_fee, 500);
    assert.deepEqual(first1.issues, []);
    assert.equal(first1.data.lines.find(line => line.title === "Prism")?.included, false);
    assert.equal(first1.data.kit_policy, KIT_POLICY);
    assert.equal(first2.signing_fee, 0);
    assert.ok(first2.commission_amount > 0, "使用不同发货行的第二张首包发票只计商品佣金");
    assert.equal(reorder.commission_amount, converted(39.045));
    assert.deepEqual(reorder.issues, []);
    assert.ok(!november.items.some(row => row.ci_id === "ci-prism-only"));
    assert.equal((await get("/api/finance/exceptions?period=2026-11&q=CI-PRISM-ONLY")).total, 0);
    assert.equal(missingStaff.commission_amount, null);
    assert.ok(missingStaff.issues.includes("CI 门店的销售归属缺失或不唯一"));
    const multi = november.items.find(row => row.ci_id === "ci-multi");
    assert.equal(multi.staff_id, "s1", "按 CI 门店取销售，订单商品行的销售字段与计提无关");
    assert.equal(multi.commission_amount, null);
    assert.equal(multi.base_amount, null);
    assert.ok(multi.issues.some(issue => issue.includes("尚未发货")));
    const sgd = november.items.find(row => row.ci_id === "ci-ce");
    assert.equal(sgd.data.fx.original_currency, "SGD");
    assert.equal(sgd.commission_amount, Number((6 * 517.93 / 730.6).toFixed(6)));
    assert.equal(november.items.find(row => row.ci_id === "ci-other").commission_amount, converted(9));
    assert.ok(!november.items.some(row => row.ci_id.startsWith("unlisted-ce-") || ["ci-next-month", "ci-hidden", "ci-cancelled", "ci-after-sales"].includes(row.ci_id)));
    assert.equal((await get("/api/finance/accruals?period=2026-11&status=review&q=SO-MULTI")).total, 1);
    const trend = await get("/api/finance/trend?period=2026-11");
    assert.equal(trend.months[0].ready, false);
    assert.equal(trend.months.at(-1).totals[0].currency, "EUR");
    assert.ok(Math.abs(trend.months.at(-1).totals[0].total - eur.shipment_amount) < 1e-8);
    const oldSnapshot = JSON.stringify(november.items);
    example.order_fulfillment_line.find(line => line._id === "ci-multi-fulfillment-1").fulfilled_at = ms(12, 2);
    assert.equal(JSON.stringify((await get("/api/finance/accruals?period=2026-11")).items), oldSnapshot);
    now = ms(11, 14);
    await authenticate();
    await get("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .20, reorder_rate: .20, signing_fee: 500,
      signing_fee_currency: "EUR", effective_from: "2026-01-01", note: "调整费率"});
    example.order.push({_id: "new-order", name: "SO-NEW", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 15)});
    example.order_details.push({_id: "new-line", order: ref("new-order"), lineitem_sku: "S200M1XNAH", lineitem_title: "新订单", lineitem_quantity: 1, sales_consultant: ref("s1")});
    example.commercial_invoice.push({_id: "ci-new", ci_no: "CI-NEW", order: ref("new-order"), customer: ref("c1"), type: "order", status: "pending", currency: "USD", _createdAt: ms(11, 20), invoice_date: ms(11, 20), subtotal_amount: 200});
    example.commercial_invoice_item.push({_id: "new-item", commercial_invoice: ref("ci-new"), order_detail: ref("new-line"), fulfillment_line: ref("new-fulfillment"), quantity: 1, unit_price: 200, discount: 0, amount: 200});
    example.order_fulfillment_line.push({_id: "new-fulfillment", commercial_invoice: ref("ci-new"), fulfilled_quantity: 1, fulfilled_at: ms(11, 20)});
    now = ms(12, 14);
    await authenticate();
    env.CRM_NAMESPACE = "package_test2__c";
    const forced = await get("/api/finance/refresh", {period: "2026-11", force: true});
    assert.equal(forced.ready, true, "刷新时保留上次已完成的结果");
    assert.equal(forced.stale, true);
    assert.equal(JSON.stringify((await get("/api/finance/accruals?period=2026-11")).items), oldSnapshot);
    await refresh("2026-11");
    const recalculated = await get("/api/finance/accruals?period=2026-11");
    assert.equal(recalculated.items.find(row => row.ci_id === "ci-reorder").rate, .10, "已计提订单保留原费率快照");
    assert.equal(recalculated.items.find(row => row.ci_id === "ci-new").rate, .20, "新订单按订单日期适用新版本");

    const late = recalculated.items.find(row => row.ci_id === "ci-multi");
    assert.equal(late.period, "2026-11");
    assert.equal(late.data.shipped_at, ms(12, 2));
    assert.equal(late.commission_amount, converted(12));
    assert.equal((await get("/api/finance/rules/staff/history?staff_id=s1")).items[0].before.reorder_rate, .10);
    await refresh("2026-12");
    const pending = await get("/api/finance/accruals?period=2026-12&kind=refund");
    assert.equal(pending.items.find(row => row.source_id === "rd1").commission_amount, null);
    assert.ok(pending.items.find(row => row.source_id === "rd1").issues.includes("待月末汇率"));
    const pendingNote = (await get("/api/finance/credit-notes?period=2026-12&q=CN-USED")).items[0];
    assert.equal(pendingNote.lines[0].matched, true);
    assert.equal(pendingNote.lines[0].settled, false);
    assert.equal(pendingNote.lines[0].fx_issue, "待月末汇率");
    now = ms(12, 31) + 86_400_000;
    await authenticate();
    const missingQuotes = await refresh("2026-12");
    assert.equal(missingQuotes.stale, false);
    assert.match((await get("/api/finance/accruals?period=2026-12&kind=refund")).items.find(row => row.source_id === "rd1").issues[0], /缺少月末中行折算价/);
    const rejectedDate = await call("/api/admin/month-end-quotes", {period: "2026-12", quote_date: "2026-12-30", quotes: {USD: 700}});
    assert.equal(rejectedDate.response.status, 400);
    await get("/api/admin/month-end-quotes", {period: "2026-12", quote_date: "2026-12-31", quotes: {USD: 700, EUR: 800, SGD: 520}});
    assert.equal((await get("/api/finance/status?period=2026-12")).settlement_stale, true);
    await refresh("2026-12");
    const december = await get("/api/finance/accruals?period=2026-12&type=ignored&kind=refund");
    assert.ok(!december.items.some(row => row.source_id.startsWith("rd-prism-")));
    const refund = december.items.find(row => row.source_id === "rd1"), unmatched = december.items.find(row => row.source_id === "rd2");
    const notes = await get("/api/finance/credit-notes?period=2026-12");
    const usedNote = notes.items.find(note => note.credit_note_no === "CN-USED");
    assert.equal(usedNote.period, "2026-12");
    assert.equal(usedNote.lines[0].original_accrual_period, "2026-11");
    assert.equal(usedNote.lines[0].matched, true);
    assert.equal(usedNote.lines[0].settled, true);
    assert.equal(usedNote.lines[0].amount, refund.commission_amount);
    assert.equal(notes.items.find(note => note.credit_note_no === "CN-NO-CI").lines[0].matched, false);
    const searchedNotes = await get("/api/finance/credit-notes?period=2026-12&q=cn-used");
    assert.equal(searchedNotes.total, 1);
    assert.deepEqual(searchedNotes.items, [usedNote]);
    const mcp = (credit_note_no, email) => worker.fetch(new Request(origin + "/mcp", {
      method: "POST", headers: email ? {"oai-authenticated-user-id": "test-user", "oai-authenticated-user-email": email} : {},
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {name: "lookup_credit_note", arguments: {credit_note_no}}}),
    }), env);
    assert.equal((await mcp("CN-USED")).status, 401);
    assert.equal((await mcp("CN-USED", "outsider@example.test")).status, 403);
    const matchedCredit = (await (await mcp("CN-USED", ownerEmail)).json()).result.structuredContent;
    assert.equal(matchedCredit.credit_note.status, "used");
    assert.equal(matchedCredit.match_status, "matched");
    assert.equal(matchedCredit.refund_details[0].match.commission_id, refund.commission_id);
    const unmatchedCredit = (await (await mcp("CN-NO-CI", ownerEmail)).json()).result.structuredContent;
    assert.equal(unmatchedCredit.match_status, "unmatched");
    assert.equal((await (await mcp("CN-ABSENT", ownerEmail)).json()).result.structuredContent.status, "not_found");
    assert.equal(refund.commission_amount, -8.81125);
    assert.equal(refund.data.fx.original_currency, "USD");
    assert.equal(refund.data.fx.quote_date, "2026-12-31");
    assert.equal(refund.staff_id, "s1");
    assert.equal(refund.data.original_sku, "B210M17XXX");
    assert.equal(refund.data.credit_note_status, "used");
    assert.equal(december.items.find(row => row.source_id === "rd-ce").commission_amount, -3.9);
    assert.equal(unmatched.commission_amount, null);
    assert.equal(unmatched.staff_id, "unassigned");
    assert.match(unmatched.issues[0], /未找到有效原 CI/);

    const overview = await get("/api/finance/overview?period=2026-12");
    assert.equal(overview.totals[0].refund_amount, -12.71125);
    assert.equal(overview.totals[0].net_amount, -12.71125);
    assert.equal(overview.issue_count, 2);
    const exceptions = await get("/api/finance/exceptions?period=2026-12&type=shipment&q=CN-NO-CI");
    assert.equal(exceptions.total, 1);
    assert.equal((await get("/api/finance/exceptions?period=2026-12&q=CN-NO-CI")).total, 1);
    const ledger = await get(`/api/finance/commissions/${encodeURIComponent("reorder:s1")}`);
    assert.deepEqual(ledger.entries.map(row => row.entry_kind).sort(), ["ci", "refund"]);

    const exported = await worker.fetch(new Request("https://unit.invalid/api/finance/export?period=2026-12",
      {headers: {Cookie: cookie}}), env);
    assert.equal(exported.status, 200);
    const exportedBuffer = new Uint8Array(await exported.arrayBuffer());
    if (process.env.TEST_EXPORT_PATH) writeFileSync(process.env.TEST_EXPORT_PATH, exportedBuffer);
    const files = unzipSync(exportedBuffer);
    const workbook = strFromU8(files["xl/workbook.xml"]);
    for (const name of ["月度汇总", "统一计提台账", "CI商品明细", "退款冲减", "待复核"]) assert.match(workbook, new RegExp(name));
    for (const route of ["/api/finance/settlements?period=2026-11", "/api/finance/fx", "/api/finance/payments"]) {
      const {response} = await call(route); assert.equal(response.status, 404);
    }
    const {response: oldPreview} = await call("/api/finance/preview/advance", {period: "2026-11"});
    assert.equal(oldPreview.status, 404);

    example.after_sales_order.push({_id: "as3", as_id: "AS3", order: ref("first"), refund_status: "refunded", currency_code: "USD"});
    example.credit_note.push({_id: "cn3", cn_no: "CN-FULL-KIT", order_no: [ref("first")], status: "used", currency_code: "USD", _createdAt: ms(12, 10)});
    const firstCIIds = new Set(["ci-first-1", "ci-first-2"]), nonCommission = new Set(["30510088", "30510054", "B210K1OXXX", "30510131", "30510134"]);
    for (const item of example.commercial_invoice_item.filter(row => firstCIIds.has(row.commercial_invoice._id))) {
      const original = example.order_details.find(line => line._id === item.order_detail._id);
      if (nonCommission.has(original.lineitem_sku)) continue;
      example.refund_details.push({_id: `full-${item._id}`, order_no: ref("first"), lookup_1e244ada11f: ref("cn3"), sku: original.lineitem_sku,
        description: original.lineitem_title, qty: item.quantity, unit_price: item.unit_price, refund_amount: item.amount, _createdAt: ms(12, 10)});
    }
    env.CRM_NAMESPACE = "package_test3__c";
    await refresh("2026-12", true);
    const fullRefund = await get("/api/finance/accruals?period=2026-12&kind=refund");
    const reversal = fullRefund.items.find(row => row.entry_kind === "signing_reversal");
    assert.equal(reversal.signing_fee, -500);
    assert.equal(reversal.signing_currency, "EUR");
    const repeated = await get("/api/finance/accruals?period=2026-12&kind=refund");
    assert.equal(repeated.items.filter(row => row.entry_kind === "signing_reversal").length, 1, "重复同步不重复冲回签约费");
  } finally { globalThis.fetch = originalFetch; }
});

test("发票缺门店或销售时按原订单补查，冲突和多选保留复核", async t => {
  t.mock.method(Date, "now", () => ms(11, 25));
  const example = fixture();
  example.customer.push({_id: "no-consultant", client_name: "订单门店"});
  example.order.push({_id: "earlier-order", customer: ref("no-consultant"), order_type: "option_regular", created_time: ms(10, 1)});
  const addInvoice = (id, orderStore, invoiceStore, name, lookup, sales) => {
    example.order.push({_id: id, name, customer: ref(orderStore), order_type: "option_regular", created_time: ms(11, 20)});
    example.commercial_invoice.push({_id: `ci-${id}`, ci_no: `CI-${id}`, order: lookup, customer: invoiceStore, type: "order",
      status: "pending", currency: "USD", invoice_date: ms(11, 21), subtotal_amount: sales.length * 100});
    for (const [index, seller] of sales.entries()) {
      const line = `${id}-${index}`;
      example.order_details.push({_id: line, order: ref(id), lineitem_sku: "S200M1XNAH", lineitem_quantity: 1, sales_consultant: seller});
      example.commercial_invoice_item.push({_id: line, commercial_invoice: ref(`ci-${id}`), order_detail: ref(line),
        fulfillment_line: ref(line), quantity: 1, amount: 100});
      example.order_fulfillment_line.push({_id: line, commercial_invoice: ref(`ci-${id}`), order: ref(id), order_detail: ref(line),
        status: "successful", fulfilled_quantity: 1, fulfilled_at: ms(11, 21)});
    }
  };
  addInvoice("fallback-id", "c1", null, "SO-ID", ref("fallback-id"), [null]);
  addInvoice("fallback-number", "c1", null, "SO-NUMBER", "SO-NUMBER", [null]);
  addInvoice("fallback-sales", "no-consultant", ref("no-consultant"), "SO-SALES", ref("fallback-sales"), [ref("s1"), ref("s1")]);
  addInvoice("fallback-conflict", "c1", ref("no-consultant"), "SO-CONFLICT", ref("fallback-conflict"), [ref("s1")]);
  addInvoice("fallback-ambiguous", "no-consultant", ref("no-consultant"), "SO-AMBIGUOUS", ref("fallback-ambiguous"), [ref("s1"), ref("s2")]);
  addInvoice("fallback-missing", "no-consultant", ref("no-consultant"), "SO-MISSING", ref("fallback-missing"), [ref("s1"), null]);
  addInvoice("fallback-duplicate", "c1", null, "SO-DUPLICATE", {name: "SO-DUPLICATE"}, [null]);
  example.order.push({_id: "other-duplicate", name: "SO-DUPLICATE", customer: ref("c1"), order_type: "option_regular", created_time: ms(11, 20)});

  const env = {...accountEnvironment(), CRM_CLIENT_ID: "only-test-id", CRM_CLIENT_SECRET: "only-test-secret", CRM_NAMESPACE: "package_fallback__c"};
  t.mock.method(globalThis, "fetch", dummyFetch(example));
  const session = await signIn(env, ownerEmail, ownerPassword);
  const Cookie = session.headers.get("Set-Cookie").split(";")[0];
  const call = async (path, body) => {
    const response = await worker.fetch(new Request(origin + path, {method: body ? "POST" : "GET", headers: {Cookie, Origin: origin},
      body: body ? JSON.stringify(body) : undefined}), env);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  await call("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .1, reorder_rate: .1, signing_fee: 0, signing_fee_currency: "USD"});
  let progress;
  for (let pass = 0; pass < 5; pass++) {
    progress = await call("/api/finance/refresh", {period: "2026-11"});
    if (!progress.stale) break;
  }
  assert.equal(progress.stale, false);
  const {items} = await call("/api/finance/accruals?period=2026-11&q=CI-fallback");
  const get = id => items.find(row => row.ci_id === `ci-fallback-${id}`);
  for (const id of ["id", "number"]) {
    const row = get(id);
    assert.equal(row.order_id, `fallback-${id}`);
    assert.equal(row.staff_id, "s1");
    assert.equal(row.data.store_id, "c1");
    assert.equal(row.data.attribution, "order_customer");
    assert.equal(row.commission_amount, 10);
    assert.deepEqual(row.issues, []);
  }
  assert.equal(get("sales").data.attribution, "order_lines");
  assert.equal(get("sales").commission_amount, 20);
  assert.match(get("conflict").issues.join(), /CI 门店与原订单门店不一致/);
  assert.match(get("duplicate").issues.join(), /缺有效原订单/);
  for (const id of ["conflict", "duplicate", "ambiguous", "missing"]) {
    assert.equal(get(id).staff_id, "unassigned");
    assert.equal(get(id).commission_amount, null);
  }
});

test("首包套餐按全单 SKU 数量匹配，汇总差额决定是否复核", () => {
  const {brochure, templates} = starterKitTemplates();
  const [english, french] = brochure.skus;
  for (const [option, template] of Object.entries(templates)) {
    const base = Object.entries(template).filter(([, qty]) => qty).map(([sku, qty]) => ({sku, qty}));
    for (const sku of [english, french]) {
      const exact = [...base, {sku, qty: 1}, {sku: "B210M17XXX", qty: 5, paidCore: false}];
      assert.deepEqual(checkStarterKit(exact), {orderKind: "first", check: {option, differences: [], distance: 0, code: null}});
    }
    const missingBrochure = checkStarterKit(base);
    assert.equal(missingBrochure.orderKind, null);
    assert.deepEqual(missingBrochure.check.differences, [{sku: `${english} / ${french}`, expected: 1, actual: 0}]);
    const extra = qty => ({sku: "B210M17XXX", qty, paidCore: true});
    const match = checkStarterKit([...base, extra(1)]);
    assert.equal(match.check.distance, 2, "缺一件并多一件，差额合计为二");
    assert.equal(checkStarterKit([...base, extra(2)]).orderKind, "reorder");
    assert.equal(checkStarterKit([...base.filter(line => !["30510088", "30510054"].includes(line.sku))]).check.distance, 3,
      "整套主品和备用框齐全，只缺配件时，仍待复核");
    const review = {decision: "approved", resolution: "non_kit", kit_policy: KIT_POLICY, kit_check: JSON.stringify(match.check)};
    assert.equal(starterKitReviewApproved(match.check, review), true);
    assert.equal(starterKitReviewApproved(match.check, {...review, resolution: "special"}), false);
    assert.equal(starterKitReviewApproved(missingBrochure.check, review), false);
  }
  assert.deepEqual(checkStarterKit([{sku: "S200M1XNAH", qty: 1}]), {orderKind: "reorder", check: null});
  assert.deepEqual(checkStarterKit([]), {orderKind: null, check: null});
  assert.deepEqual(checkStarterKit([{sku: "S200M1XNAH", qty: null}]), {orderKind: null, check: null});
});

test("签约费跨月份和销售仍按门店只计提一次，后续相同配置仍为首包", async t => {
  t.mock.method(Date, "now", () => ms(11, 25));
  const example = fixture();
  example.order.find(order => order._id === "reorder").created_time = ms(9, 1);
  example.customer.find(store => store._id === "c1").sales_consultant = null;
  example.sales_staff.push({_id: "s2", sales_agent: "后续销售", status: "active"});
  example.order.push({_id: "repeat-kit", name: "SO-REPEAT", customer: ref("c1"), order_type: "option_regular", created_time: ms(11, 15)});
  const originalKit = example.order_details.filter(line => line.order._id === "first" && line.lineitem_sku);
  example.order_details.push(...originalKit.map(line => ({...line, _id: `second-${line._id}`, order: ref("repeat-kit"), sales_consultant: ref("s2")})));
  example.commercial_invoice.find(row => row._id === "ci-first-1").invoice_date = ms(10, 31);
  example.order_fulfillment_line.find(row => row._id === "ci-first-1-fulfillment-0").fulfilled_at = ms(10, 31);
  const original = example.commercial_invoice_item.find(row => row._id === "ci-first-1-item-0");
  example.commercial_invoice.push({_id: "ci-repeat-kit", ci_no: "CI-REPEAT", order: ref("repeat-kit"), customer: ref("c1"),
    type: "order", status: "pending", currency: "USD", invoice_date: ms(11, 18), subtotal_amount: 100});
  example.commercial_invoice_item.push({...original, _id: "repeat-item", commercial_invoice: ref("ci-repeat-kit"),
    order_detail: ref(`second-${original.order_detail._id}`), fulfillment_line: ref("repeat-shipment")});
  example.order_fulfillment_line.push({_id: "repeat-shipment", commercial_invoice: ref("ci-repeat-kit"), order: ref("repeat-kit"),
    order_detail: ref(`second-${original.order_detail._id}`), status: "successful", fulfilled_quantity: 1, fulfilled_at: ms(11, 18)});

  const env = {...accountEnvironment(), CRM_CLIENT_ID: "only-test-id", CRM_CLIENT_SECRET: "only-test-secret", CRM_NAMESPACE: "package_repeat_kit__c"};
  t.mock.method(globalThis, "fetch", dummyFetch(example));
  const session = await signIn(env, ownerEmail, ownerPassword);
  const Cookie = session.headers.get("Set-Cookie").split(";")[0];
  const api = async (path, body) => {
    const response = await worker.fetch(new Request(origin + path, {method: body ? "POST" : "GET", headers: {Cookie, Origin: origin},
      body: body ? JSON.stringify(body) : undefined}), env);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  for (const staff_id of ["s1", "s2"]) {
    await api("/api/finance/rules/staff", {staff_id, starter_rate: .12, reorder_rate: .08, signing_fee: 500, signing_fee_currency: "USD"});
  }
  async function finish(period) {
    for (let pass = 0; pass < 5; pass++) {
      const progress = await api("/api/finance/refresh", {period});
      if (!progress.stale) return (await api(`/api/finance/accruals?period=${period}`)).items;
    }
    assert.fail(`月份未就绪 ${period}`);
  }
  const later = await finish("2026-11");
  const repeat = later.find(row => row.ci_id === "ci-repeat-kit");
  assert.equal(repeat.order_kind, "first");
  assert.equal(repeat.staff_id, "s2");
  assert.equal(repeat.rate, .12);
  assert.equal(repeat.signing_fee, 0);
  assert.equal(later.find(row => row.ci_id === "ci-first-2").signing_fee, 0);
  assert.equal(later.find(row => row.ci_id === "ci-reorder").order_kind, "reorder");
  const first = (await finish("2026-10")).find(row => row.ci_id === "ci-first-1");
  assert.equal(first.order_kind, "first");
  assert.equal(first.staff_id, "s1");
  assert.equal(first.signing_fee, 500);
});

test("迁移清单完整，新增台账迁移可重复执行", () => {
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
  assert.deepEqual(journal.entries.map(entry => entry.tag), ["0000_commission", "0001_live_previews", "0002_staff_visibility", "0003_order_commission_rule", "0004_unified_commission_ledger", "0005_invoice_accrual_only", "0006_monthly_ci_refresh", "0007_accounts", "0008_sales_staff_scope", "0009_month_end_fx"]);
  const db = new DatabaseSync(":memory:");
  for (const file of journal.entries.slice(0, 4)) db.exec(readFileSync(`drizzle/${file.tag}.sql`, "utf8"));
  for (let pass = 0; pass < 2; pass++) {
    for (const file of journal.entries.slice(4, 8)) db.exec(readFileSync(`drizzle/${file.tag}.sql`, "utf8"));
  }
  db.exec(readFileSync("drizzle/0008_sales_staff_scope.sql", "utf8"));
  db.exec(readFileSync("drizzle/0009_month_end_fx.sql", "utf8"));
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='invoice_commission_entry'").get();
  assert.equal(table.name, "invoice_commission_entry");
  db.exec("INSERT INTO invoice_refresh(period,refreshed_at) VALUES('2025-01',1)");
  assert.equal(db.prepare("SELECT completed_policy_version AS version FROM invoice_refresh").get().version, 0);
  db.close();
});

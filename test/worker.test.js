import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import worker from "../dist/server/index.js";
import { checkStarterKit, starterKitTemplates } from "../worker/starter-kit.js";

function sqlite() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0000_commission", "0001_live_previews", "0002_staff_visibility", "0003_order_commission_rule", "0004_unified_commission_ledger", "0005_invoice_accrual_only"]) {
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
const ref = _id => ({_id});
const output = data => Response.json({code: 0, data});
const readValue = value => value && typeof value === "object" && !Array.isArray(value) ? value._id : value;

function fixture() {
  const data = {
    order: [
      {_id: "first", name: "SO-FIRST", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "pending", created_time: ms(10, 15)},
      {_id: "reorder", name: "SO-REORDER", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 2)},
      {_id: "missing-staff", name: "SO-NO-STAFF", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 3)},
      {_id: "multi", name: "SO-MULTI", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 6)},
      {_id: "ce", name: "SO-CE", customer: ref("c1"), customer_type: "option_d714f6578e5", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 4)},
      {_id: "no-ci", name: "SO-NO-CI", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 5)},
    ],
    order_details: [], sales_staff: [{_id: "s1", sales_agent: "测试销售", status: "active"}], customer: [{_id: "c1", client_name: "测试门店"}],
    commercial_invoice: [], commercial_invoice_item: [], order_fulfillment_line: [],
    after_sales_order: [
      {_id: "as1", as_id: "AS1", order: ref("reorder"), refund_status: "refunded", currency_code: "USD"},
      {_id: "as2", as_id: "AS2", order: ref("no-ci"), refund_status: "refunded", currency_code: "USD"},
    ],
    credit_note: [
      {_id: "cn1", cn_no: "CN-USED", order_no: [ref("reorder")], status: "used", currency_code: "USD", _createdAt: ms(12, 5)},
      {_id: "cn2", cn_no: "CN-NO-CI", order_no: [ref("no-ci")], status: "active", currency_code: "USD", _createdAt: ms(12, 6)},
    ],
    refund_details: [
      {_id: "rd1", order_no: ref("reorder"), lookup_1e244ada11f: ref("cn1"), sku: "10110031", description: "旧编码镜框", qty: 1, unit_price: 100.70, refund_amount: 100.70, _createdAt: ms(12, 5)},
      {_id: "rd2", order_no: ref("no-ci"), lookup_1e244ada11f: ref("cn2"), sku: "10110022", description: "无原CI", qty: 1, unit_price: 50, refund_amount: 50, _createdAt: ms(12, 6)},
    ],
  };
  const kit = starterKitTemplates().templates["4+6"];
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
    {_id: "multi-1", order: ref("multi"), lineitem_sku: "S200M1XNAH", lineitem_title: "已归属商品", lineitem_quantity: 1, sales_consultant: ref("s1")},
    {_id: "multi-2", order: ref("multi"), lineitem_sku: "B210M17XXX", lineitem_title: "缺销售商品", lineitem_quantity: 1, sales_consultant: null},
  );
  const addCI = (id, order, created, invoiceDate, lines) => {
    data.commercial_invoice.push({_id: id, ci_no: id.toUpperCase(), order: ref(order), customer: ref("c1"), type: "order", status: "pending", currency: "USD", _createdAt: created, invoice_date: invoiceDate,
      subtotal_amount: lines.reduce((sum, line) => sum + line.amount, 0)});
    lines.forEach((line, lineIndex) => data.commercial_invoice_item.push({_id: `${id}-item-${lineIndex}`, commercial_invoice: ref(id), order_detail: ref(line.orderLine),
      fulfillment_line: null, quantity: line.qty || 1, unit_price: line.amount / (line.qty || 1), discount: 0, amount: line.amount}));
  };
  const kitLines = data.order_details.filter(line => line.order._id === "first"), firstFrame = kitLines.find(line => line.lineitem_sku === "S200M1XNAH");
  addCI("ci-first-1", "first", ms(11, 5), ms(10, 1), [{orderLine: firstFrame._id, qty: 1, amount: 100}]);
  addCI("ci-first-2", "first", ms(11, 8), ms(10, 2), kitLines.filter(line => line._id !== firstFrame._id).map(line => ({orderLine: line._id, qty: line.lineitem_quantity, amount: 10})));
  addCI("ci-reorder", "reorder", ms(11, 10), ms(9, 1), [{orderLine: "re-line-1", amount: 289.75}, {orderLine: "re-line-2", amount: 100.70}]);
  addCI("ci-missing-staff", "missing-staff", ms(11, 11), ms(11, 11), [{orderLine: "re-line-3", amount: 80}]);
  addCI("ci-multi", "multi", ms(11, 13), ms(11, 13), [{orderLine: "multi-1", amount: 50}, {orderLine: "multi-2", amount: 70}]);
  addCI("ci-ce", "ce", ms(11, 12), ms(11, 12), [{orderLine: "ce-line", amount: 60}]);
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

test("CI 创建月计提、历史费率、退款冲减和四页交付形成闭环", async () => {
  const example = fixture(), originalFetch = globalThis.fetch;
  globalThis.fetch = dummyFetch(example);
  const env = {DB: sqlite(), CRM_CLIENT_ID: "only-test-id", CRM_CLIENT_SECRET: "only-test-secret", CRM_NAMESPACE: "package_test1__c"};
  const call = async (path, body) => {
    const response = await worker.fetch(new Request(`https://unit.invalid${path}`, {method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: {"oai-authenticated-user-id": "owner-test", "oai-authenticated-user-email": "owner@example.test"}}), env);
    return {response, data: await response.json()};
  };
  const get = async (path, body) => {
    const {response, data} = await call(path, body);
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  try {
    const unauthenticated = await worker.fetch(new Request("https://unit.invalid/api/health"), env);
    assert.equal(unauthenticated.status, 401, "API 必须要求 Sites 登录身份");
    const health = await worker.fetch(new Request("https://unit.invalid/healthz"), env);
    assert.equal(health.status, 200);
    const crossOrigin = await worker.fetch(new Request("https://unit.invalid/api/finance/refresh", {method: "POST", body: JSON.stringify({period: "2026-11"}),
      headers: {"oai-authenticated-user-id": "owner-test", Origin: "https://attacker.invalid"}}), env);
    assert.equal(crossOrigin.status, 403, "写操作拒绝跨站来源");
    const htmlResponse = await worker.fetch(new Request("https://unit.invalid/"), env);
    const html = await htmlResponse.text();
    assert.match(htmlResponse.headers.get("Content-Security-Policy"), /object-src 'none'/);
    for (const label of ["总览", "发票佣金计提", "异常中心", "销售与 SKU 规则"]) assert.match(html, new RegExp(label));
    assert.doesNotMatch(html, /data-tab="settlements"|data-tab="orders"|汇率管理/);
    await get("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .10, reorder_rate: .10, signing_fee: 500,
      signing_fee_currency: "EUR", effective_from: "2020-01-01", note: "测试费率"});

    const history = await get("/api/finance/history");
    assert.deepEqual(history.periods, ["2026-11", "2026-12"]);
    const novemberOverview = await get("/api/finance/overview?period=2026-11");
    assert.equal(novemberOverview.ci_count, 4, "多销售 CI 只计一次");
    const november = await get("/api/finance/accruals?period=2026-11");
    const first1 = november.items.find(row => row.ci_id === "ci-first-1"), first2 = november.items.find(row => row.ci_id === "ci-first-2");
    const reorder = november.items.find(row => row.ci_id === "ci-reorder"), missingStaff = november.items.find(row => row.ci_id === "ci-missing-staff");
    assert.equal(first1.period, "2026-11");
    assert.equal(first1.commission_amount, 10, JSON.stringify(first1));
    assert.equal(first1.signing_fee, 500);
    assert.equal(first2.signing_fee, 0);
    assert.equal(reorder.commission_amount, 39.045);
    assert.equal(missingStaff.commission_amount, null);
    assert.ok(missingStaff.issues.includes("订单行缺销售顾问"));
    const multiRows = november.items.filter(row => row.ci_id === "ci-multi");
    assert.equal(multiRows.length, 2);
    assert.equal(multiRows.find(row => row.staff_id === "s1").commission_amount, 5);
    assert.equal(multiRows.find(row => row.staff_id === "unassigned").commission_amount, null);
    assert.ok(!november.items.some(row => row.order_id === "ce"));

    await get("/api/finance/rules/staff", {staff_id: "s1", starter_rate: .20, reorder_rate: .20, signing_fee: 500,
      signing_fee_currency: "EUR", effective_from: "2026-01-01", note: "调整费率"});
    example.order.push({_id: "new-order", name: "SO-NEW", customer: ref("c1"), customer_type: "option_5d714f6578e", order_type: "option_regular", financial_status_1: "paid", created_time: ms(11, 15)});
    example.order_details.push({_id: "new-line", order: ref("new-order"), lineitem_sku: "S200M1XNAH", lineitem_title: "新订单", lineitem_quantity: 1, sales_consultant: ref("s1")});
    example.commercial_invoice.push({_id: "ci-new", ci_no: "CI-NEW", order: ref("new-order"), customer: ref("c1"), type: "order", status: "pending", currency: "USD", _createdAt: ms(11, 20), invoice_date: ms(11, 20), subtotal_amount: 200});
    example.commercial_invoice_item.push({_id: "new-item", commercial_invoice: ref("ci-new"), order_detail: ref("new-line"), fulfillment_line: null, quantity: 1, unit_price: 200, discount: 0, amount: 200});
    env.CRM_NAMESPACE = "package_test2__c";
    const recalculated = await get("/api/finance/accruals?period=2026-11");
    assert.equal(recalculated.items.find(row => row.ci_id === "ci-reorder").rate, .10, "已计提订单保留原费率快照");
    assert.equal(recalculated.items.find(row => row.ci_id === "ci-new").rate, .20, "新订单按订单日期适用新版本");

    const december = await get("/api/finance/accruals?period=2026-12&type=ignored&kind=refund");
    const refund = december.items.find(row => row.source_id === "rd1"), unmatched = december.items.find(row => row.source_id === "rd2");
    assert.equal(refund.commission_amount, -10.07);
    assert.equal(refund.staff_id, "s1");
    assert.equal(refund.data.original_sku, "B210M17XXX");
    assert.equal(refund.data.credit_note_status, "used");
    assert.equal(unmatched.commission_amount, null);
    assert.equal(unmatched.staff_id, "unassigned");
    assert.match(unmatched.issues[0], /未找到原 CI/);

    const overview = await get("/api/finance/overview?period=2026-12");
    assert.equal(overview.totals[0].refund_amount, -10.07);
    assert.equal(overview.totals[0].net_amount, -10.07);
    assert.equal(overview.issue_count, 1);
    const exceptions = await get("/api/finance/exceptions?period=2026-12&type=refund");
    assert.equal(exceptions.total, 1);
    assert.equal((await get("/api/finance/exceptions?period=2026-12&q=CN-NO-CI")).total, 1);
    const ledger = await get(`/api/finance/commissions/${encodeURIComponent("reorder:s1")}`);
    assert.deepEqual(ledger.entries.map(row => row.entry_kind).sort(), ["ci", "refund"]);

    const exported = await worker.fetch(new Request("https://unit.invalid/api/finance/export?period=2026-12",
      {headers: {"oai-authenticated-user-id": "owner-test", "oai-authenticated-user-email": "owner@example.test"}}), env);
    assert.equal(exported.status, 200);
    const exportedBuffer = new Uint8Array(await exported.arrayBuffer());
    if (process.env.TEST_EXPORT_PATH) writeFileSync(process.env.TEST_EXPORT_PATH, exportedBuffer);
    const files = unzipSync(exportedBuffer);
    const workbook = strFromU8(files["xl/workbook.xml"]);
    for (const name of ["月度汇总", "统一计提台账", "CI商品明细", "退款冲减"]) assert.match(workbook, new RegExp(name));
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
    const fullRefund = await get("/api/finance/accruals?period=2026-12&kind=refund");
    const reversal = fullRefund.items.find(row => row.entry_kind === "signing_reversal");
    assert.equal(reversal.signing_fee, -500);
    assert.equal(reversal.signing_currency, "EUR");
    const repeated = await get("/api/finance/accruals?period=2026-12&kind=refund");
    assert.equal(repeated.items.filter(row => row.entry_kind === "signing_reversal").length, 1, "重复同步不重复冲回签约费");
  } finally { globalThis.fetch = originalFetch; }
});

test("首包英文和法文折页分别校验，4+6 与 4+11+1 数量明确", () => {
  const config = starterKitTemplates();
  assert.equal(config.templates["4+6"]["30510131"], 1);
  assert.equal(config.templates["4+6"]["30510134"], 1);
  assert.equal(config.templates["4+6"]["99990006"], 6);
  assert.equal(config.templates["4+6"]["99990003"], 0);
  assert.equal(config.templates["4+11+1"]["99990006"], 11);
  assert.equal(config.templates["4+11+1"]["99990003"], 1);
  const lines = Object.entries(config.templates["4+6"]).filter(([, qty]) => qty).map(([sku, qty]) => ({sku, qty}));
  const check = checkStarterKit("option_5d714f6578e", lines);
  assert.equal(check.code, null);
  const missingFrench = lines.map(line => line.sku === "30510134" ? {...line, qty: 0} : line);
  const difference = checkStarterKit("option_5d714f6578e", missingFrench);
  assert.equal(difference.code, "kit_review");
  assert.ok(difference.differences.some(row => row.sku === "30510134" && row.expected === 1 && row.actual === 0));
});

test("迁移清单完整，新增台账迁移可重复执行", () => {
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
  assert.deepEqual(journal.entries.map(entry => entry.tag), ["0000_commission", "0001_live_previews", "0002_staff_visibility", "0003_order_commission_rule", "0004_unified_commission_ledger", "0005_invoice_accrual_only"]);
  const db = new DatabaseSync(":memory:");
  for (const file of journal.entries.slice(0, 4)) db.exec(readFileSync(`drizzle/${file.tag}.sql`, "utf8"));
  for (let pass = 0; pass < 2; pass++) {
    for (const file of journal.entries.slice(4)) db.exec(readFileSync(`drizzle/${file.tag}.sql`, "utf8"));
  }
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='invoice_commission_entry'").get();
  assert.equal(table.name, "invoice_commission_entry");
  db.close();
});

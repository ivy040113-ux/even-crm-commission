/* 发票佣金计提：所有金额和异常均来自同源计提 API。 */
import { createListFilters, dateFilter, updateLocalList } from "/list-filters.js";

const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
const fmt = (value, digits = 2) => value === null || value === undefined || value === "" ? "—" : Number(value).toLocaleString("en-US", {maximumFractionDigits: digits});
const money = (value, currency = "") => `${fmt(value)}${currency ? " " + esc(currency) : ""}`;
const timestampDate = value => {
  const number = Number(value);
  return value && Number.isFinite(number) ? new Date(number < 1e12 ? number * 1000 : number) : null;
};
const dateTime = value => timestampDate(value)?.toLocaleString("zh-CN", {hour12: false, timeZone: "Asia/Shanghai"}) || "—";
const localDayFormat = new Intl.DateTimeFormat("en", {timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"});
function localDay(value) {
  const date = timestampDate(value);
  if (!date || !Number.isFinite(date.getTime())) return "";
  const parts = Object.fromEntries(localDayFormat.formatToParts(date).map(({type, value}) => [type, value]));
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
}
const qs = object => {
  const params = new URLSearchParams();
  Object.entries(object).forEach(([key, value]) => { if (value !== "" && value !== null && value !== undefined) params.set(key, value); });
  return params.toString();
};
async function api(path, options = {}) {
  const result = await fetch(path, {headers: {"Content-Type": "application/json"}, ...options, body: options.body ? JSON.stringify(options.body) : undefined});
  if (result.status === 401) location.reload();
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || `HTTP ${result.status}`);
  return data;
}
let toastTimer;
function toast(message, error = false) {
  const element = $("#toast");
  element.textContent = message;
  element.className = `toast${error ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.add("hidden"), 4200);
}
function emptyRow(columns, text = "暂无数据") { return `<tr><td colspan="${columns}" class="empty">${esc(text)}</td></tr>`; }
function openDrawer(title, html) {
  $("#drawerTitle").textContent = title;
  $("#drawerBody").innerHTML = html;
  $$("#drawerBody table").forEach(updateLocalList);
  $("#drawerOverlay").classList.remove("hidden");
  $("#detailDrawer").classList.remove("hidden");
}
function closeDrawer() {
  $("#drawerOverlay").classList.add("hidden");
  $("#detailDrawer").classList.add("hidden");
  $("#drawerBody").innerHTML = "";
}
async function guard(fn) { try { await fn(); } catch (error) { toast(error.message, true); } }

const TITLES = {dashboard: "总览", accruals: "发票佣金计提", exceptions: "异常中心", rules: "销售与 SKU 规则", accounts: "账号管理", audit: "操作审计", logs: "运行日志"};
const adminTabs = new Set(["accounts", "audit", "logs"]);
const ROLE_NAMES = {admin: "全局管理员", finance: "财务人员"};
const EVENT_NAMES = {login: "登录", account_change: "账号修改", scheduled_sync: "定时同步", manual_sync: "手动同步",
  background_sync: "后台更新", request_error: "接口错误"};
const AUDIT_NAMES = {staff: "人员费率", sku: "SKU 规则", refund_alias: "退款 SKU 别名", review: "异常复核"};
const RESULT_NAMES = {success: "成功", complete: "本批完成", invoices: "处理中 · CI", refunds: "处理中 · 退款",
  invalid_credentials: "账号或密码错误", error: "失败"};
const ENTRY_KIND = {ci: "CI 发货计提", refund: "退款冲减", signing_reversal: "签约费冲回"};
const ORDER_KIND = {first: "首包", reorder: "Reorder"};
let statusTimer;
let periodObserver = 0;
const manualRefreshes = new Set();
const state = {trend: [], tab: "dashboard", period: null, meta: {staff: [], periods: []}, accrualPage: 1, accrualPages: 0,
  accrualView: "entries", refundPage: 1, refundNotes: new Map(),
  exceptionPage: 1, exceptionPages: 0, rowMap: new Map(), staffRules: [], staffDirectory: [], skuRules: []};
const listRequests = {};
const isAccrualView = view => state.tab === "accruals" && state.accrualView === view;
const historyFields = {time: dateFilter("时间"), action: "操作", actor: "执行者", target: "对象", result: "结果"};
const listSources = {
  accruals: {path: "/api/finance/accruals", context: () => ({period: state.period, staff_id: $("#accrualStaff").value,
    kind: $("#accrualKind").value, status: $("#accrualState").value, q: $("#accrualSearch").value.trim()})},
  refunds: {path: "/api/finance/credit-notes", context: () => ({period: state.period, q: $("#refundSearch").value.trim()})},
  exceptions: {path: "/api/finance/exceptions", context: () => ({period: state.period, type: $("#exceptionType").value,
    q: $("#exceptionSearch").value.trim()})},
  audit: {path: "/api/finance/audit"},
  logs: {path: "/api/admin/logs"},
};
function listApi(list, params, signal) {
  const source = listSources[list];
  return api(`${source.path}?${qs({...source.context?.(), ...params})}`, {signal});
}
function remoteFilters(list, table, fields, onChange) {
  return createListFilters($(table), fields, onChange, (field, q, signal) =>
    listApi(list, {option_field: field, option_q: q, filters: filtersParam(list)}, signal));
}
const listFilters = {
  accruals: remoteFilters("accruals", "#accrualsTable", {
    document: "CI / 单据", occurred_at: dateFilter("单据日期"), shipped_at: dateFilter("发货日期"), order: "订单号", store: "门店", staff: "销售",
    order_kind: "首复购", base_amount: "计佣基数", commission_amount: "商品计提", signing_fee: "签约费", currency: "结算币种",
    rate: "费率", status: "状态", issues: "异常原因", entry_kind: "记录类型", signing_currency: "签约费币种",
  }, () => { state.accrualPage = 1; if (isAccrualView("entries")) guard(loadAccruals); }),
  refunds: remoteFilters("refunds", "#refundTable", {
    document: "信用单号", occurred_at: dateFilter("信用单创建时间"), period: "冲减月份", refund_amount: "退款原币金额",
    match: "原计提匹配", status: "冲减状态", commission_amount: "商品佣金冲减", signing_fee: "签约费冲回",
  }, () => { state.refundPage = 1; if (isAccrualView("refunds")) guard(loadRefunds); }),
  exceptions: remoteFilters("exceptions", "#exceptionsTable", {
    order: "订单号", document: "CI / 单据", staff: "销售", issues: "异常原因", occurred_at: dateFilter("单据日期"),
  }, () => { state.exceptionPage = 1; if (state.tab === "exceptions") guard(loadExceptions); }),
  audit: remoteFilters("audit", "#auditTable", historyFields, () => { if (state.tab === "audit") guard(() => loadAdminHistory("audit")); }),
  logs: remoteFilters("logs", "#logTable", historyFields, () => { if (state.tab === "logs") guard(() => loadAdminHistory("logs")); }),
};

function filtersParam(list) {
  const values = listFilters[list]();
  return Object.keys(values).length ? JSON.stringify(values) : "";
}

function startListRequest(list) {
  const filters = filtersParam(list), request = Symbol();
  listRequests[list] = request;
  return {filters, current: () => listRequests[list] === request && filtersParam(list) === filters};
}

function registerRows(rows) {
  const normalized = (rows || []).map(row => ({...row, issues: row.issues || [], data: row.data || {}}));
  for (const row of normalized) state.rowMap.set(String(row.entry_id), row);
  return normalized;
}
function kindTag(kind) { return `<span class="tag ${kind === "first" ? "first" : "reorder"}">${esc(ORDER_KIND[kind] || kind || "待核对")}</span>`; }
function entryKindTag(kind) { return `<span class="tag ${kind === "ci" ? "ok" : "warn"}">${esc(ENTRY_KIND[kind] || kind)}</span>`; }
function issueTags(issues) { return (issues || []).map(issue => `<span class="tag warn">${esc(issue)}</span>`).join(" "); }
function staffOptions(selected = "") {
  return (state.meta.staff || []).map(staff => `<option value="${esc(staff.staff_id)}" ${staff.staff_id === selected ? "selected" : ""}>${esc(staff.name)}</option>`).join("");
}
function groupedMoney(rows, field, currencyField = "currency") {
  const values = new Map();
  for (const row of rows || []) values.set(row[currencyField] || "—", (values.get(row[currencyField] || "—") || 0) + Number(row[field] || 0));
  return [...values.entries()].filter(([, value]) => Math.abs(value) > 1e-9).map(([currency, value]) => money(value, currency)).join(" / ") || "0";
}
function setStatus(selector, refreshed) {
  const element = $(selector);
  element.textContent = refreshed?.refreshed_at ? `更新于 ${dateTime(refreshed.refreshed_at)}`
    : refreshed?.preview ? "阶段结果，整月数据仍在更新" : "";
  if (refreshed?.settlement_stale) element.textContent = refreshed.ready ? "结算币种重算中 · 下方为上次保存结果"
    : refreshed.preview ? "正在重算 · 当前为已读取的结算数据" : "正在按 EUR / USD 重算";
  if (refreshed?.invoice_scope_stale) element.textContent = refreshed.ready ? "正在按最新计佣规则重算 · 下方为上次保存结果"
    : refreshed.preview ? "正在按最新计佣规则重算 · 当前为阶段结果" : "正在按最新计佣规则重算";
  element.hidden = !element.textContent;
}

async function loadMeta() {
  const meta = await api("/api/finance/meta");
  state.meta = meta;
  state.period = state.period || meta.default_period;
  $("#globalPeriod").value = state.period;
  $("#globalPeriod").max = meta.current;
  const selected = $("#accrualStaff").value;
  $("#accrualStaff").innerHTML = '<option value="">全部销售</option>' + staffOptions(selected);
}
async function activate(tab) {
  if (adminTabs.has(tab) && state.user?.role !== "admin") tab = "dashboard";
  state.tab = tab;
  $$(".nav-item").forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  $$(".tab-panel").forEach(panel => panel.classList.toggle("active", panel.dataset.panel === tab));
  $("#pageTitle").textContent = TITLES[tab];
  const showPeriod = tab !== "rules" && !adminTabs.has(tab);
  $("#periodPicker").classList.toggle("hidden", !showPeriod);
  $("#btnRefresh").classList.toggle("hidden", !showPeriod);
  $("#syncStatus").hidden = true;
  history.replaceState(null, "", tab === "accruals" && state.accrualView === "refunds" ? "#accruals/refunds" : `#${tab}`);
  if (adminTabs.has(tab)) {
    clearTimeout(statusTimer);
    periodObserver++;
    return tab === "accounts" ? loadAccounts() : loadAdminHistory(tab);
  }
  await guard(openPeriod);
}

async function loadAccounts() {
  const {items} = await api("/api/admin/accounts");
  state.accounts = items;
  const rows = items.map(account => `<tr><td>${esc(account.email)}</td><td>${esc(ROLE_NAMES[account.role])}</td>
    <td>${account.enabled ? "启用" : "停用"}</td><td data-filter-day="${localDay(account.updated_at)}">${dateTime(account.updated_at)}</td>
    <td><button class="btn btn-mini" data-action="edit-account" data-email="${esc(account.email)}">编辑</button></td></tr>`).join("");
  $("#accountTable").innerHTML = `<thead><tr><th>邮箱</th><th>角色</th><th>状态</th><th data-filter-date>更新时间</th><th>操作</th></tr></thead>
    <tbody>${rows || emptyRow(5)}</tbody>`;
  updateLocalList($("#accountTable"));
}

function openAccount(account) {
  openDrawer(account ? "编辑账号" : "新增账号", `<form class="form-grid" id="accountForm" method="post" action="/api/admin/accounts">
    <label class="span-2">邮箱<input name="email" class="input" type="email" maxlength="254" value="${esc(account?.email)}" required ${account ? "readonly" : ""} /></label>
    <label>角色<select name="role" class="input"><option value="finance">财务人员</option><option value="admin" ${account?.role === "admin" ? "selected" : ""}>全局管理员</option></select></label>
    <label>状态<select name="enabled" class="input"><option value="yes">启用</option><option value="no" ${account?.enabled === 0 ? "selected" : ""}>停用</option></select></label>
    <label class="span-2">${account ? "新密码" : "密码"}<input name="password" class="input" type="password"
      autocomplete="new-password" minlength="8" maxlength="256" ${account ? 'placeholder="留空保持原密码"' : "required"} /></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button></div></form>`);
}

async function saveAccountForm(form) {
  const data = Object.fromEntries(new FormData(form));
  if (!data.password) delete data.password;
  data.enabled = data.enabled === "yes";
  await api("/api/admin/accounts", {method: "POST", body: data});
  closeDrawer();
  await loadAccounts();
}

async function loadAdminHistory(tab, page = 1) {
  const isAudit = tab === "audit";
  const {filters, current} = startListRequest(tab);
  const {items, has_more} = await listApi(tab, {page, filters});
  if (state.tab !== tab || !current()) return;
  const rows = items.map(item => {
    const action = isAudit ? AUDIT_NAMES[item.entity_type] : EVENT_NAMES[item.action];
    const target = isAudit ? item.entity_id : item.target;
    const result = isAudit ? item.detail : RESULT_NAMES[item.result] || item.result;
    const detail = isAudit || item.action === "account_change"
      ? `<details><summary>查看记录</summary><pre class="audit-detail">${esc(JSON.stringify(JSON.parse(result), null, 2))}</pre></details>`
      : esc(result);
    return `<tr><td>${dateTime(item.created_at)}</td><td>${esc(action || item.action)}</td><td>${esc(item.actor || "系统")}</td>
      <td>${esc(target || "—")}</td><td>${detail}</td></tr>`;
  }).join("");
  $(isAudit ? "#auditTable" : "#logTable").innerHTML = `<thead><tr><th>时间</th><th>操作</th><th>执行者</th><th>对象</th><th>结果</th></tr></thead>
    <tbody>${rows || emptyRow(5, filters ? "暂无匹配记录" : "暂无数据")}</tbody>`;
  $(isAudit ? "#auditPager" : "#logPager").innerHTML =
    `<button class="btn btn-mini" data-action="admin-history" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button>
    <span class="muted">第 ${page} 页</span>
    <button class="btn btn-mini" data-action="admin-history" data-page="${page + 1}" ${has_more ? "" : "disabled"}>下一页</button>`;
}
async function loadCurrent() {
  if (state.tab === "dashboard") return loadDashboard();
  if (state.tab === "accruals") return state.accrualView === "refunds" ? loadRefunds() : loadAccruals();
  if (state.tab === "exceptions") return loadExceptions();
  const tab = $("[data-rule-tab].active")?.dataset.ruleTab || "staff";
  return showRuleTab(tab);
}

async function loadDashboard() {
  const period = state.period, data = await api(`/api/finance/overview?${qs({period})}`);
  if (state.period !== period || state.tab !== "dashboard") return;
  const available = data.refreshed.ready || data.refreshed.preview;
  const tiles = [
    ["有效 CI", available ? fmt(data.ci_count, 0) : "—", ""],
    ["商品计提", available ? groupedMoney(data.totals, "shipment_amount") : "—", "accent"],
    ["退款冲减", available ? groupedMoney(data.totals, "refund_amount") : "—", ""],
    ["签约费净额", available ? groupedMoney(data.totals, "signing_fee") : "—", ""],
    ["净计提", available ? groupedMoney(data.totals, "net_amount") : "—", "accent"],
    ["待复核", available ? fmt(data.issue_count, 0) : "—", data.issue_count ? "warn" : ""],
  ];
  $("#dashboardTiles").innerHTML = tiles.map(([label, value, style]) => `<div class="tile ${style}"><div class="label">${esc(label)}</div><div class="value ${String(value).length > 18 ? "small" : ""}">${esc(value)}</div></div>`).join("");
  setStatus("#dashboardFreshness", data.refreshed);
  if (data.fx_pending) {
    const freshness = $("#dashboardFreshness");
    freshness.textContent += ` · ${data.fx_pending} 条跨币种记录待汇率，商品计提和退款汇总暂未包含这些金额`;
    freshness.hidden = false;
  }
  const rows = data.staff.map(row => `<tr><td><button class="btn btn-mini" data-action="filter-staff" data-id="${esc(row.staff_id)}">${esc(row.staff_name)}</button></td>
    <td>${esc(row.currency || "—")}</td><td class="num">${fmt(row.ci_count, 0)}</td><td class="num">${fmt(row.order_count, 0)}</td>
    <td class="num">${fmt(row.base_amount)}</td><td class="num">${fmt(row.shipment_amount)}</td><td class="num">${fmt(row.refund_amount)}</td>
    <td class="num">${fmt(row.signing_fee)}</td><td class="num strong">${fmt(row.net_amount)}</td><td class="num">${fmt(row.issue_count, 0)}</td></tr>`).join("");
  $("#dashboardStaff").innerHTML = `<thead><tr><th>销售</th><th>结算币种</th><th class="num">CI 数</th><th class="num">订单数</th><th class="num">计佣基数</th>
    <th class="num">商品计提</th><th class="num">退款冲减</th><th class="num">签约费净额</th><th class="num">净计提</th><th class="num">待复核</th></tr></thead>
    <tbody>${rows || emptyRow(10, data.refreshed.ready ? "本月暂无计提记录" : "正在读取本月计提…")}</tbody>`;
  updateLocalList($("#dashboardStaff"));
  await loadTrend(period);
}

async function loadTrend(period) {
  const {months} = await api("/api/finance/trend?" + qs({period}));
  if (state.tab !== "dashboard" || state.period !== period) return;
  state.trend = months;
  const picker = $("#trendCurrency"), selected = picker.value;
  const currencies = [...new Set(months.flatMap(month => month.totals.map(row => row.currency)))].sort();
  picker.innerHTML = currencies.map(currency => `<option>${esc(currency)}</option>`).join("");
  picker.hidden = !currencies.length;
  if (currencies.includes(selected)) picker.value = selected;
  renderTrend();
}

function renderTrend() {
  const currency = $("#trendCurrency").value, months = state.trend;
  if (!currency) {
    $("#trendChart").textContent = months.some(month => !month.ready) ? "历史月份准备中…" : "暂无商品计提数据";
    return;
  }
  const points = months.map(month => ({...month, value: month.totals.find(row => row.currency === currency)?.total || 0}));
  const max = Math.max(1, ...points.map(point => point.value));
  $("#trendChart").innerHTML = `<div class="trend-scroll"><div class="trend-bars" role="list">${points.map(point => {
    const label = `${point.period} ${point.ready ? money(point.value, currency) : "待同步"}`;
    return `<div role="listitem" class="trend-point" title="${esc(label)}" aria-label="${esc(label)}"><div class="trend-track">
      <div class="trend-bar${point.ready ? "" : " pending"}" style="--bar-height:${point.ready ? 100 * point.value / max : 0}%"></div></div>
      <span>${esc(point.period.slice(2))}</span></div>`;
  }).join("")}</div></div>`;
}

async function loadAccruals() {
  const period = state.period;
  const {filters, current} = startListRequest("accruals");
  const data = await listApi("accruals", {page: state.accrualPage, filters});
  if (!isAccrualView("entries") || state.period !== period || !current()) return;
  state.accrualPage = data.page; state.accrualPages = data.pages;
  const items = registerRows(data.items);
  $("#accrualCount").textContent = `${data.refreshed.ready ? "共" : "已读取"} ${data.total} 条`;
  $('[data-action="export-period"]').disabled = !data.refreshed.ready || data.refreshed.settlement_stale || data.refreshed.invoice_scope_stale;
  $("#accrualPage").textContent = `第 ${data.pages ? data.page : 0} / ${data.pages} 页`;
  $('[data-action="accruals-prev"]').disabled = data.page <= 1;
  $('[data-action="accruals-next"]').disabled = data.page >= data.pages;
  setStatus("#accrualFreshness", data.refreshed);
  const rows = items.map(row => `<tr><td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.ci_no || row.data.cn_no || row.source_id)}</button>
    ${row.entry_kind === "ci" ? "" : `<div class="tiny">${esc(ENTRY_KIND[row.entry_kind])}</div>`}</td>
    <td>${dateTime(row.occurred_at)}</td><td>${dateTime(row.data.shipped_at)}</td><td>${esc(row.order_name || row.order_id || "—")}</td>
    <td>${esc(row.data.store_name || "—")}</td><td>${esc(row.staff_name || "—")}</td><td>${kindTag(row.order_kind)}</td>
    <td class="num">${fmt(row.base_amount)}</td><td class="num strong">${fmt(row.commission_amount)}</td>
    <td class="num">${row.signing_fee ? money(row.signing_fee, row.signing_currency) : fmt(row.signing_fee)}</td><td>${esc(row.currency || "—")}</td>
    <td class="num">${row.rate == null ? "—" : `${fmt(row.rate * 100)}%`}</td>
    <td>${row.issues.length ? `<span class="tag warn" title="${esc(row.issues.join("；"))}">待复核</span>` : `<span class="tag ok">${row.entry_kind === "ci" ? "已计提" : "已冲减"}</span>`}</td></tr>`).join("");
  $("#accrualsTable").innerHTML = `<thead><tr><th>CI / 单据</th><th>单据日期</th><th>发货日期</th><th>订单号</th><th>门店</th><th>销售</th><th>首复购</th>
    <th class="num">计佣基数</th><th class="num">商品计提</th><th class="num">签约费</th><th>结算币种</th><th class="num">费率</th><th>状态</th></tr></thead>
    <tbody>${rows || emptyRow(13, data.refreshed.ready ? "暂无匹配记录" : "正在准备月度计提…")}</tbody>`;
}

function selectAccrualView(view) {
  state.accrualView = view;
  $$("[data-accrual-view]").forEach(button => {
    const active = button.dataset.accrualView === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  $$("[data-accrual-content]").forEach(panel => panel.classList.toggle("hidden", panel.dataset.accrualContent !== view));
}

function refundTag(label, style) {
  return `<span class="tag ${style}">${esc(label)}</span>`;
}

function refundTotals(lines, amountKey, currencyKey) {
  const totals = new Map();
  for (const line of lines) {
    if (line[amountKey] == null) continue;
    const currency = line[currencyKey] || "";
    totals.set(currency, (totals.get(currency) || 0) + Number(line[amountKey]));
  }
  return [...totals].map(([currency, amount]) => money(amount, currency)).join(" / ") || "—";
}

function refundNoteRow(note) {
  const refundLines = note.lines.filter(line => line.entry_kind === "refund");
  const matchLines = refundLines.length ? refundLines : note.lines;
  const matched = matchLines.filter(line => line.matched).length;
  const matchLabel = matched === matchLines.length ? "全部匹配" : matched ? "部分匹配" : "未匹配";
  const settled = note.lines.filter(line => line.settled).length;
  const pendingFx = note.lines.some(line => !line.settled && line.fx_issue);
  const settlement = settled === note.lines.length ? "已冲减" : settled ? "部分冲减" : pendingFx ? "待汇率" : "待处理";
  const signs = note.lines.filter(line => line.entry_kind === "signing_reversal");
  return `<tr>
    <td><button class="btn btn-mini" data-action="open-credit-note" data-id="${esc(note.key)}">${esc(note.credit_note_no || "未提供信用单号")}</button></td>
    <td>${dateTime(note.occurred_at)}</td><td>${esc(note.period)}</td><td class="num">${refundTotals(refundLines, "refund_amount", "refund_currency")}</td>
    <td>${refundTag(matchLabel, matched === matchLines.length ? "ok" : "warn")}<div class="tiny">${matched} / ${matchLines.length} 行</div></td>
    <td>${refundTag(settlement, settled === note.lines.length ? "ok" : "warn")}${pendingFx && settled ? '<div class="tiny">部分待汇率</div>' : ""}</td>
    <td class="num strong">${refundTotals(refundLines, "amount", "currency")}</td>
    <td class="num">${refundTotals(signs, "amount", "currency")}</td></tr>`;
}

async function loadRefunds() {
  const period = state.period;
  const {filters, current} = startListRequest("refunds");
  const data = await listApi("refunds", {page: state.refundPage, filters});
  if (!isAccrualView("refunds") || state.period !== period || !current()) return;
  state.refundPage = data.page;
  state.refundNotes = new Map(data.items.map(note => [note.key, note]));
  $("#refundCount").textContent = `共 ${data.total} 单`;
  $("#refundPage").textContent = `第 ${data.pages ? data.page : 0} / ${data.pages} 页`;
  $('[data-action="refunds-prev"]').disabled = data.page <= 1;
  $('[data-action="refunds-next"]').disabled = data.page >= data.pages;
  setStatus("#refundFreshness", {...data.refreshed, preview: false});
  const empty = data.refreshed.ready ? "所选月份暂无匹配的信用单" : "所选月份暂无已保存的退款记录";
  $("#refundTable").innerHTML = `<thead><tr><th>信用单号</th><th>信用单创建时间</th><th>冲减月份</th>
    <th class="num">退款原币金额</th><th>原计提匹配</th><th>冲减状态</th><th class="num">商品佣金冲减</th><th class="num">签约费冲回</th></tr></thead>
    <tbody>${data.items.map(refundNoteRow).join("") || emptyRow(8, empty)}</tbody>`;
}

function openCreditNote(key) {
  const note = state.refundNotes.get(key);
  if (!note) return;
  const rows = note.lines.map(line => {
    const signing = line.entry_kind === "signing_reversal";
    const match = line.matched ? refundTag("已匹配", "ok") : refundTag("未匹配", "warn");
    const settled = line.settled ? refundTag("已冲减", "ok") : refundTag(line.fx_issue ? "待汇率" : "待处理", "warn");
    const original = line.commission_id ? `<button class="btn btn-mini" data-action="open-commission" data-id="${esc(line.commission_id)}">查看完整台账</button>` : "";
    return `<tr><td class="wrap">${esc(signing ? "签约费冲回" : line.sku || "—")}
      ${signing ? "" : `<div class="tiny">${esc(line.description)}</div>`}</td>
      <td>${esc(line.order || "—")}<div class="tiny">${esc([line.store, line.staff].filter(Boolean).join(" · "))}</div></td>
      <td class="num">${fmt(line.quantity)}</td><td class="num">${money(line.refund_amount, line.refund_currency)}</td>
      <td>${esc(line.invoice_no || "—")}<div class="tiny">${esc(line.original_accrual_period || "")}</div>${original}</td>
      <td>${match}<div class="tiny">${esc(line.match_method)}</div></td><td class="wrap">${settled}
      ${line.issues.length ? `<div class="tiny">${esc(line.issues.join("；"))}</div>` : ""}</td>
      <td class="num">${money(line.amount, line.currency)}</td></tr>`;
  }).join("");
  openDrawer(note.credit_note_no || "信用单详情", `<div class="drawer-section">
    <p class="card-sub">创建时间 ${dateTime(note.occurred_at)} · 冲减月份 ${esc(note.period)}</p>
    <div class="table-wrap"><table><thead><tr><th>退款商品</th><th>订单</th><th class="num">数量</th><th class="num">退款原币金额</th>
      <th>原发票 / 计提月份</th><th>匹配状态</th><th>冲减状态</th><th class="num">冲减金额</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
}

function kitReviewBox(row) {
  const check = row.data.kit_check;
  if (row.provisional || !check?.code || !row.issues.includes("首包配置待复核")) return "";
  return `<div class="review-box"><strong>首包配置复核</strong><div class="review-actions">
    <label>结论<select id="kitResolution" class="input"><option value="non_kit">确认按 Reorder 计提</option></select></label>
    <label>复核备注<input id="kitReviewNote" class="input" placeholder="必填，记录判断依据" /></label>
    <button class="btn btn-mini btn-primary" data-action="review-kit" data-id="${esc(row.entry_id)}" data-order="${esc(row.order_id)}" data-code="${esc(check.code)}" data-review-action="resolve">确认并保存</button>
    <button class="btn btn-mini" data-action="review-kit" data-id="${esc(row.entry_id)}" data-order="${esc(row.order_id)}" data-code="${esc(check.code)}" data-review-action="ignore">复核不通过</button></div></div>`;
}
function openEntry(id) {
  const row = state.rowMap.get(id);
  if (!row) return;
  const fx = row.data.fx;
  const originalCurrency = fx?.original_currency || row.currency;
  const fxRate = fx?.rate ? `1 ${originalCurrency} = ${fmt(fx.rate, 10)} ${row.currency}` : fx?.issue || "—";
  const info = [["记录类型", ENTRY_KIND[row.entry_kind] || row.entry_kind], ["期间", row.period], ["订单", row.order_name || row.order_id],
    ["CI / Credit Note", row.ci_no || row.data.cn_no || "—"], ["销售", row.staff_name || "—"], ["首复购", ORDER_KIND[row.order_kind] || "—"],
    [row.entry_kind === "ci" && row.data.invoice_date ? "发票日期" : "创建时间", dateTime(row.occurred_at)],
    ...(row.data.source_created_at ? [["发票创建时间", dateTime(row.data.source_created_at)]] : []), ["发货日期", dateTime(row.data.shipped_at)], ["门店", row.data.store_name || "—"], ["原订单日期", dateTime(row.order_date)],
    ["原币", originalCurrency || "—"], ["结算币种", fx ? row.currency || "—" : "旧口径"],
    ...(fx ? [["原币计佣基数", money(fx.original_base_amount, originalCurrency)], ["折算汇率", fxRate], ["中行折算价日期", fx.quote_date || "—"]] : []),
    ["计提基数", money(row.base_amount, row.currency)], ["费率", row.rate === null ? "—" : `${fmt(row.rate * 100)}%`],
    ["商品佣金", money(row.commission_amount, row.currency)], ["签约费", row.signing_fee ? money(row.signing_fee, row.signing_currency) : "—"],
  ].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div>${esc(value)}</div></div>`).join("");
  const lines = (row.data.lines || []).map(line => `<tr><td>${esc(line.sku || "—")}<div class="tiny">${esc(line.title || "")}</div></td>
    <td class="num">${fmt(line.order_qty)}</td><td class="num">${fmt(line.qty)}</td><td class="num">${fmt(line.price)}</td>
    <td class="num">${fmt(line.discount)}</td><td class="num">${money(line.amount, originalCurrency)}</td>
    <td>${line.included ? '<span class="tag ok">计佣</span>' : '<span class="tag">不计</span>'}<div class="tiny">${esc(line.reason || "")}</div></td>
    <td class="tiny">${esc(line.order_line_id || "—")}</td></tr>`).join("");
  const formula = row.commission_amount == null ? "" : `${money(row.base_amount, row.currency)} × ${fmt(row.rate * 100)}% = ${money(row.commission_amount, row.currency)}`;
  const differences = (row.data.kit_check?.differences || []).map(line => `<tr><td>${esc(line.sku)}</td><td class="num">${fmt(line.expected)}</td><td class="num">${fmt(line.actual)}</td></tr>`).join("");
  const refundInfo = row.entry_kind === "refund" ? `<div class="drawer-section info-grid">
    ${[["退款 SKU", row.data.refund_sku], ["原 SKU", row.data.original_sku], ["匹配方式", row.data.match_method], ["冲减比例", row.data.ratio === undefined ? "—" : fmt(row.data.ratio * 100) + "%"],
      ["原 CI 台账", row.data.original_ci_entry_id], ["原订单行", row.data.original_order_line_id]].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div class="wrap">${esc(value || "—")}</div></div>`).join("")}</div>` : "";
  openDrawer(row.ci_no || row.data.cn_no || row.order_name || "计提详情", `<div class="drawer-section"><div class="info-grid">${info}</div>
    ${formula ? `<p class="card-sub">${formula}</p>` : ""}
    ${row.provisional ? "" : `<button class="btn btn-mini" data-action="open-commission" data-id="${esc(row.commission_id)}">查看订单与销售完整台账</button>`}</div>
    ${row.issues.length ? `<div class="drawer-section">${issueTags(row.issues)}</div>` : ""}${refundInfo}${kitReviewBox(row)}
    ${differences ? `<div class="drawer-section"><h3>首包数量差异</h3><div class="table-wrap"><table><thead><tr><th>SKU</th><th class="num">要求</th><th class="num">订单</th></tr></thead><tbody>${differences}</tbody></table></div></div>` : ""}
    ${lines ? `<div class="drawer-section"><h3>CI 商品明细</h3><div class="table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">订单数量</th><th class="num">发货数量</th><th class="num">单价</th><th class="num">折扣</th><th class="num">折后金额</th><th>计佣原因</th><th>原订单行 ID</th></tr></thead><tbody>${lines}</tbody></table></div></div>` : ""}`);
}

async function openCommission(id) {
  const data = await api(`/api/finance/commissions/${encodeURIComponent(id)}`);
  const entries = registerRows(data.entries);
  const rows = entries.map(row => `<tr><td>${entryKindTag(row.entry_kind)}</td><td>${esc(row.period)}</td><td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.ci_no || row.data.cn_no || row.source_id)}</button></td>
    <td class="num">${money(row.base_amount, row.currency)}</td><td class="num">${money(row.commission_amount, row.currency)}</td><td class="num">${row.signing_fee ? money(row.signing_fee, row.signing_currency) : "—"}</td>
    <td>${row.issues.length ? `<span class="tag warn">${row.issues.length} 项异常</span>` : '<span class="tag ok">正常</span>'}</td></tr>`).join("");
  openDrawer(`${data.order_name || data.order_id} · ${data.staff_name}`, `<div class="drawer-section info-grid">
    ${[["订单", data.order_name || data.order_id], ["销售", data.staff_name], ["首复购", ORDER_KIND[data.order_kind] || "—"], ["原订单日期", dateTime(data.order_date)], ["台账 ID", data.commission_id]].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div class="wrap">${esc(value || "—")}</div></div>`).join("")}</div>
    <div class="drawer-section"><div class="table-wrap"><table><thead><tr><th>类型</th><th>期间</th><th>来源</th><th class="num">基数</th><th class="num">商品佣金</th><th class="num">签约费</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
}

async function exportPeriod() {
  const result = await fetch(`/api/finance/export?${qs({period: state.period})}`);
  if (!result.ok) {
    const data = await result.json().catch(() => null);
    throw new Error(data?.error || "导出失败");
  }
  const url = URL.createObjectURL(await result.blob()), link = document.createElement("a");
  link.href = url; link.download = `发票佣金计提_${state.period}.xlsx`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadExceptions() {
  const period = state.period, {type, q} = listSources.exceptions.context();
  const {filters, current} = startListRequest("exceptions");
  const data = await listApi("exceptions", {page: state.exceptionPage, filters});
  if (state.tab !== "exceptions" || state.period !== period || !current()) return;
  state.exceptionPage = data.page; state.exceptionPages = data.pages; state.exceptionTotal = data.total;
  const items = registerRows(data.items);
  $("#exceptionsCount").textContent = `${data.refreshed.ready ? "共" : "已发现"} ${data.total} 条`;
  $("#exceptionsPage").textContent = `第 ${data.pages ? data.page : 0} / ${data.pages} 页`;
  $('[data-action="exceptions-prev"]').disabled = data.page <= 1;
  $('[data-action="exceptions-next"]').disabled = data.page >= data.pages;
  setStatus("#exceptionFreshness", data.refreshed);
  const rows = items.map(row => `<tr><td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.order_name || row.order_id)}</button><div class="tiny">${esc(row.ci_no || row.data.cn_no || "—")}</div></td>
    <td>${esc(row.staff_name || "—")}</td><td><details class="issue-details"><summary>${row.issues.length} 项原因</summary><ul>${row.issues.map(issue => `<li>${esc(issue)}</li>`).join("")}</ul></details></td><td>${dateTime(row.occurred_at)}</td></tr>`).join("");
  const empty = type || q || filters ? "暂无匹配记录" : data.refreshed.ready ? "本月暂无异常" : "等待更多数据…";
  $("#exceptionsTable").innerHTML = `<thead><tr><th>订单 / 单据</th><th>销售</th><th>异常原因</th><th>单据日期</th></tr></thead><tbody>${rows || emptyRow(4, empty)}</tbody>`;
}

async function loadStaffRules() {
  const data = await api("/api/finance/rules/staff");
  state.staffRules = data.items; state.staffDirectory = data.directory;
  const rows = [...data.items].sort((a, b) => a.staff_name.localeCompare(b.staff_name)).map(rule => `<tr><td class="strong">${esc(rule.staff_name)}<div class="tiny">${esc(rule.staff_id)}</div></td>
    <td class="num">${fmt(rule.starter_rate * 100)}%</td><td class="num">${fmt(rule.reorder_rate * 100)}%</td><td>${["EUR", "USD"].includes(rule.signing_fee_currency) ? esc(rule.signing_fee_currency) : "待核对"}</td><td class="num">${fmt(rule.signing_fee)}</td>
    <td><span class="tag ${rule.configured ? "ok" : ""}">${rule.configured ? "已配置" : "预置规则"}</span></td>
    <td><div class="row-actions"><button class="btn btn-mini" data-action="edit-staff-rule" data-id="${esc(rule.staff_id)}">编辑</button><button class="btn btn-mini" data-action="staff-rule-history" data-id="${esc(rule.staff_id)}">变更记录</button></div></td></tr>`).join("");
  $("#staffRulesTable").innerHTML = `<thead><tr><th>销售</th><th class="num">首包比例</th><th class="num">Reorder 比例</th><th>结算币种</th><th class="num">签约费</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows || emptyRow(7)}</tbody>`;
  updateLocalList($("#staffRulesTable"));
}
function openStaffRule(rule) {
  const current = rule || {}, configured = new Set(state.staffRules.map(item => item.staff_id));
  const options = state.staffDirectory.filter(person => !configured.has(person.staff_id) || person.staff_id === current.staff_id)
    .map(person => `<option value="${esc(person.staff_id)}" ${person.staff_id === current.staff_id ? "selected" : ""}>${esc(person.name)}</option>`).join("");
  const currencies = selected => `<option value="" ${["EUR", "USD"].includes(selected) ? "" : "selected"} disabled>请选择</option>` +
    ["EUR", "USD"].map(value => `<option ${value === selected ? "selected" : ""}>${value}</option>`).join("");
  openDrawer(rule ? `${current.staff_name} · 编辑费率` : "新增人员费率", `<form id="staffRuleForm" class="form-grid">
    ${rule ? `<input name="staff_id" type="hidden" value="${esc(current.staff_id)}" />` : `<label class="span-2">CRM 销售<select name="staff_id" class="input" required><option value="">请选择</option>${options}</select></label>`}
    <label>首包佣金比例（%）<input name="starter_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? current.starter_rate * 100 : ""}" required /></label>
    <label>Reorder 比例（%）<input name="reorder_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? current.reorder_rate * 100 : ""}" required /></label>
    <label>新店签约费<input name="signing_fee" class="input" type="number" min="0" step="0.01" value="${rule ? current.signing_fee : 0}" required /></label>
    <label>佣金与签约费结算币种<select name="signing_fee_currency" class="input" required>${currencies(current.signing_fee_currency)}</select></label>
    <label class="span-2">备注<textarea name="note" class="input">${esc(current.note || "")}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button><button class="btn" type="button" data-action="close-drawer">取消</button></div></form>`);
}
async function openMonthQuotes(period = state.period) {
  const data = await api("/api/admin/month-end-quotes?" + qs({period}));
  const rates = Object.entries(data.quotes).map(([currency, quote]) => `${currency} ${quote.rate}`).sort().join("\n");
  openDrawer("月末中行折算价", `<form id="monthQuotesForm" class="form-grid">
    <label>月份<input name="period" class="input" type="month" value="${esc(period)}" required /></label>
    <label>牌价日期<input name="quote_date" class="input" type="date" value="${esc(data.quote_date)}" required /></label>
    <p class="card-sub span-2">使用该月最后一个外汇交易工作日的中行折算价，按每 100 外币折人民币填写。每行填一组币种和折算价，例如 USD 670.8。</p>
    <label class="span-2">折算价<textarea name="quotes" class="input" rows="8" required>${esc(rates)}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button></div></form>`);
  $("#monthQuotesForm [name=period]").addEventListener("change", event => {
    if (event.target.value) guard(() => openMonthQuotes(event.target.value));
  });
}
async function saveMonthQuotes(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  const quotes = {};
  for (const line of data.quotes.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.trim().match(/^([A-Z]{3})\s+(\d+(?:\.\d+)?)$/i);
    if (!match || Object.hasOwn(quotes, match[1].toUpperCase())) throw new Error("每行填写一个币种及折算价，币种不可重复");
    quotes[match[1].toUpperCase()] = Number(match[2]);
  }
  await api("/api/admin/month-end-quotes", {method: "POST", body: {...data, quotes}});
  closeDrawer();
  toast(`${data.period} 折算价已保存，等待该月重算`);
}
async function saveStaffRule(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.starter_rate = Number(data.starter_rate) / 100; data.reorder_rate = Number(data.reorder_rate) / 100; data.signing_fee = Number(data.signing_fee);
  await api("/api/finance/rules/staff", {method: "POST", body: data});
  closeDrawer(); toast("人员费率已保存并保留历史版本"); await Promise.all([loadStaffRules(), loadMeta()]);
}
async function openStaffRuleHistory(staffId) {
  const data = await api(`/api/finance/rules/staff/history?${qs({staff_id: staffId})}`);
  const rate = value => value === null || value === undefined ? "—" : `${fmt(value * 100)}%`;
  const rows = data.items.map(change => `<tr><td data-filter-day="${localDay(change.created_at)}">${dateTime(change.created_at)}</td><td>${esc(change.actor)}</td>
    <td data-filter-day="${esc(change.after.effective_from || localDay(change.created_at))}">${esc(change.after.effective_from || "保存时")}</td>
    <td>${rate(change.before?.starter_rate)} → ${rate(change.after.starter_rate)}<div class="tiny">Reorder ${rate(change.before?.reorder_rate)} → ${rate(change.after.reorder_rate)}</div></td>
    <td>${money(change.before?.signing_fee, change.before?.signing_fee_currency)} → ${money(change.after.signing_fee, change.after.signing_fee_currency)}</td><td class="wrap">${esc(change.after.note || "—")}</td></tr>`).join("");
  openDrawer("人员费率变更记录", `<div class="drawer-section table-wrap"><table><thead><tr><th data-filter-date>修改时间</th><th>操作人</th><th data-filter-date>生效日期</th><th>费率变化</th><th>签约费变化</th><th>备注</th></tr></thead><tbody>${rows || emptyRow(6)}</tbody></table></div>`);
}

async function loadSkuRules() {
  const data = await api("/api/sku-rules"); state.skuRules = data.items;
  const rows = data.items.map((rule, index) => `<tr><td class="strong">${esc(rule.sku_key)}</td><td>${esc(rule.match_type)}</td><td>${esc(rule.category)}</td><td>${esc(rule.kit_role)}</td>
    <td><select class="input" data-sku-index="${index}"><option value="1" ${rule.commissionable ? "selected" : ""}>计佣</option><option value="0" ${!rule.commissionable ? "selected" : ""}>不计佣</option></select></td>
    <td class="wrap">${esc(rule.note || "")}</td><td><button class="btn btn-mini" data-action="save-sku" data-index="${index}">保存</button></td></tr>`).join("");
  $("#skuRulesTable").innerHTML = `<thead><tr><th>SKU / 前缀</th><th>匹配</th><th>分类</th><th>首包角色</th><th>计佣</th><th>说明</th><th>操作</th></tr></thead><tbody>${rows}</tbody>`;
  updateLocalList($("#skuRulesTable"));
}
async function saveSku(index) {
  const rule = state.skuRules[index], select = $(`[data-sku-index="${index}"]`);
  await api("/api/finance/rules/skus", {method: "POST", body: {sku_key: rule.sku_key, commissionable: Number(select.value)}});
  toast("SKU 规则已保存"); await loadSkuRules();
}
async function loadKits() {
  if ($("#kitRules table")) return;
  const data = await api("/api/finance/rules/kits");
  const renderRow = ([sku, qty]) => `<tr><td>${esc(sku)}</td><td class="num">${fmt(qty, 0)}</td></tr>`;
  const alternative = [data.brochure.skus.join(" / ") + "（任选）", data.brochure.quantity];
  $("#kitRules").innerHTML = `<div class="kit-grid">
    ${Object.entries(data.templates).map(([name, skus]) => `<div class="drawer-section"><h3>${esc(name)}</h3><div class="table-wrap"><table><thead><tr><th>SKU</th><th class="num">数量</th></tr></thead><tbody>${Object.entries(skus).map(renderRow).join("")}${renderRow(alternative)}</tbody></table></div></div>`).join("")}</div>`;
  $$("#kitRules table").forEach(updateLocalList);
}
async function loadAliases() {
  const data = await api("/api/finance/rules/refund-aliases");
  const rows = data.items.map(item => `<tr><td class="strong">${esc(item.refund_sku)}</td><td>${esc(item.crm_sku)}</td></tr>`).join("");
  $("#aliasRulesTable").innerHTML = `<thead><tr><th>退款旧 SKU</th><th>CRM 商品 SKU</th></tr></thead><tbody>${rows || emptyRow(2)}</tbody>`;
  updateLocalList($("#aliasRulesTable"));
}
async function saveAlias(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  await api("/api/finance/rules/refund-aliases", {method: "POST", body: data});
  form.reset(); toast("SKU 别名已保存，下次同步生效"); await loadAliases();
}
async function showRuleTab(tab) {
  $$("[data-rule-tab]").forEach(button => button.classList.toggle("active", button.dataset.ruleTab === tab));
  const panels = {staff: "#ruleStaff", skus: "#ruleSkus", kits: "#ruleKits", aliases: "#ruleAliases"};
  Object.entries(panels).forEach(([key, selector]) => $(selector).classList.toggle("hidden", key !== tab));
  if (tab === "staff") return loadStaffRules();
  if (tab === "skus") return loadSkuRules();
  if (tab === "kits") return loadKits();
  return loadAliases();
}
async function reviewKit(button) {
  const note = $("#kitReviewNote")?.value.trim() || "";
  if (!note) throw new Error("请填写复核备注");
  await api(`/api/finance/orders/${encodeURIComponent(button.dataset.order)}/review`, {method: "POST", body: {
    code: button.dataset.code, action: button.dataset.reviewAction, resolution: $("#kitResolution")?.value || null, note, entry_id: button.dataset.id,
  }});
  closeDrawer(); toast("首包复核结果已保存"); await openPeriod();
}

function showSyncProgress(period, progress) {
  if (state.period !== period || state.tab === "rules") return;
  const status = $("#syncStatus");
  const message = progress.phase === "refunds" ? "CI 已读取，正在核对退款"
    : progress.scanned ? `已读取 ${fmt(progress.scanned, 0)} 张 CI，正在继续读取` : "正在读取 CI";
  status.textContent = `${period} · ${message}`;
  status.hidden = false;
}

async function openPeriod() {
  const period = state.period, observer = ++periodObserver;
  clearTimeout(statusTimer);
  $("#btnRefresh").disabled = manualRefreshes.has(period);
  $("#syncStatus").hidden = true;
  await loadCurrent();
  if (observer !== periodObserver || state.tab === "rules") return;

  let previous;
  const readStatus = async () => {
    let delay = 45_000;
    try {
      const progress = await api("/api/finance/status?" + qs({period}));
      if (observer !== periodObserver) return;
      const changed = previous && (progress.refreshed_at !== previous.refreshed_at
        || (progress.preview && (progress.scanned !== previous.scanned || progress.phase !== previous.phase)));
      if (changed || (!previous && progress.preview)) await loadCurrent();
      else if (previous && state.tab === "dashboard") await loadTrend(period);
      if (observer !== periodObserver) return;
      if (progress.stale || !progress.ready || manualRefreshes.has(period)) showSyncProgress(period, progress);
      else $("#syncStatus").hidden = true;
      previous = progress;
      if (progress.stale) delay = 6000;
    } catch {
      if (observer !== periodObserver) return;
    }
    statusTimer = setTimeout(readStatus, delay);
  };
  void readStatus();
}

async function refreshCurrentMonth() {
  const period = state.period;
  if (!period || manualRefreshes.has(period)) return;
  manualRefreshes.add(period);
  $("#btnRefresh").disabled = true;
  showSyncProgress(period, {});
  try {
    await api("/api/finance/refresh", {method: "POST", body: {period, force: true}});
  } catch (error) {
    if (state.period === period) $("#syncStatus").hidden = true;
    throw error;
  } finally {
    manualRefreshes.delete(period);
    if (state.period === period) $("#btnRefresh").disabled = false;
  }
  if (state.period === period && state.tab !== "rules") await openPeriod();
}

document.addEventListener("click", event => {
  const accrualView = event.target.closest("[data-accrual-view]");
  if (accrualView && accrualView.dataset.accrualView !== state.accrualView) {
    selectAccrualView(accrualView.dataset.accrualView);
    guard(() => activate("accruals"));
    return;
  }
  const ruleTab = event.target.closest("[data-rule-tab]");
  if (ruleTab) { guard(() => showRuleTab(ruleTab.dataset.ruleTab)); return; }
  const element = event.target.closest("[data-action]");
  if (!element) return;
  const action = element.dataset.action;
  if (action === "close-drawer") { closeDrawer(); return; }
  guard(async () => {
    if (action === "open-entry") return openEntry(element.dataset.id);
    if (action === "open-commission") return openCommission(element.dataset.id);
    if (action === "open-credit-note") return openCreditNote(element.dataset.id);
    if (action === "filter-staff") {
      if (![...$("#accrualStaff").options].some(option => option.value === element.dataset.id)) {
        $("#accrualStaff").insertAdjacentHTML("beforeend", `<option value="${esc(element.dataset.id)}">未分配</option>`);
      }
      $("#accrualStaff").value = element.dataset.id; state.accrualPage = 1;
      selectAccrualView("entries");
      return activate("accruals");
    }
    if (action === "accruals-prev") { state.accrualPage--; return loadAccruals(); }
    if (action === "accruals-next") { state.accrualPage++; return loadAccruals(); }
    if (action === "refunds-prev" || action === "refunds-next") {
      state.refundPage += action === "refunds-prev" ? -1 : 1;
      return loadRefunds();
    }
    if (action === "exceptions-prev") { state.exceptionPage--; return loadExceptions(); }
    if (action === "exceptions-next") { state.exceptionPage++; return loadExceptions(); }
    if (action === "load-accruals") { state.accrualPage = 1; return loadAccruals(); }
    if (action === "load-exceptions") { state.exceptionPage = 1; return loadExceptions(); }
    if (action === "export-period") return exportPeriod();
    if (action === "new-staff-rule") return openStaffRule();
    if (action === "month-end-quotes") return openMonthQuotes();
    if (action === "edit-staff-rule") return openStaffRule(state.staffRules.find(rule => rule.staff_id === element.dataset.id));
    if (action === "staff-rule-history") return openStaffRuleHistory(element.dataset.id);
    if (action === "save-sku") return saveSku(Number(element.dataset.index));
    if (action === "review-kit") return reviewKit(element);
    if (action === "logout") {
      await api("/api/auth/logout", {method: "POST"});
      return location.reload();
    }
    if (action === "add-account") return openAccount();
    if (action === "edit-account") return openAccount(state.accounts?.find(account => account.email === element.dataset.email));
    if (action === "admin-history" && adminTabs.has(state.tab)) return loadAdminHistory(state.tab, Number(element.dataset.page));
  });
});
document.addEventListener("submit", event => {
  if (event.target.id === "refundSearchForm") {
    event.preventDefault();
    state.refundPage = 1;
    return guard(loadRefunds);
  }
  if (event.target.id === "monthQuotesForm") {
    event.preventDefault();
    return guard(() => saveMonthQuotes(event.target));
  }
  if (event.target.id === "accountForm") {
    event.preventDefault();
    return guard(() => saveAccountForm(event.target));
  }
  if (!["staffRuleForm", "aliasForm"].includes(event.target.id)) return;
  event.preventDefault();
  guard(() => event.target.id === "staffRuleForm" ? saveStaffRule(event.target) : saveAlias(event.target));
});
$$(".nav-item").forEach(button => button.addEventListener("click", () => guard(() => activate(button.dataset.tab))));
$("#globalPeriod").addEventListener("change", () => guard(async () => {
  if (!$("#globalPeriod").value) { $("#globalPeriod").value = state.period; return; }
  state.period = $("#globalPeriod").value; state.accrualPage = 1; state.refundPage = 1; state.exceptionPage = 1; await openPeriod();
}));
$("#btnRefresh").addEventListener("click", () => guard(refreshCurrentMonth));
$("#trendCurrency").addEventListener("change", renderTrend);
$("#accrualState").addEventListener("change", () => guard(() => { state.accrualPage = 1; return loadAccruals(); }));
$("#accrualSearch").addEventListener("keydown", event => { if (event.key === "Enter") guard(() => { state.accrualPage = 1; return loadAccruals(); }); });
$("#accrualStaff").addEventListener("change", () => guard(() => { state.accrualPage = 1; return loadAccruals(); }));
$("#accrualKind").addEventListener("change", () => guard(() => { state.accrualPage = 1; return loadAccruals(); }));
$("#exceptionType").addEventListener("change", () => guard(() => { state.exceptionPage = 1; return loadExceptions(); }));
$("#exceptionSearch").addEventListener("keydown", event => { if (event.key === "Enter") guard(() => { state.exceptionPage = 1; return loadExceptions(); }); });
$("#drawerOverlay").addEventListener("click", closeDrawer);
document.addEventListener("keydown", event => { if (event.key === "Escape") closeDrawer(); });

(async function init() {
  await guard(async () => {
    const {user} = await api("/api/auth/session");
    state.user = user;
    $("#signedInEmail").textContent = user.email;
    if (user.role === "admin") $$("[data-admin]").forEach(button => button.classList.remove("hidden"));
  });
  if (!state.user) return;
  const today = new Date(Date.now() + 8 * 3600000);
  state.period = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const requested = location.hash.slice(1), tab = ["settlements", "orders", "accruals/refunds"].includes(requested) ? "accruals" : requested;
  if (requested === "accruals/refunds") selectAccrualView("refunds");
  await Promise.all([guard(loadMeta), guard(() => activate(Object.hasOwn(TITLES, tab) ? tab : "dashboard"))]);
})();

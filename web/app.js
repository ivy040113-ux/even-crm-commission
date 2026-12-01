/* 发票佣金计提：所有金额和异常均来自同源计提 API。 */
const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
const fmt = (value, digits = 2) => value === null || value === undefined || value === "" ? "—" : Number(value).toLocaleString("en-US", {maximumFractionDigits: digits});
const money = (value, currency = "") => `${fmt(value)}${currency ? " " + esc(currency) : ""}`;
const dateTime = value => {
  const number = Number(value);
  return value && Number.isFinite(number) ? new Date(number < 1e12 ? number * 1000 : number).toLocaleString("zh-CN", {hour12: false, timeZone: "Asia/Shanghai"}) : "—";
};
const qs = object => {
  const params = new URLSearchParams();
  Object.entries(object).forEach(([key, value]) => { if (value !== "" && value !== null && value !== undefined) params.set(key, value); });
  return params.toString();
};
async function api(path, options = {}) {
  const result = await fetch(path, {headers: {"Content-Type": "application/json"}, ...options, body: options.body ? JSON.stringify(options.body) : undefined});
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
  $("#drawerOverlay").classList.remove("hidden");
  $("#detailDrawer").classList.remove("hidden");
}
function closeDrawer() {
  $("#drawerOverlay").classList.add("hidden");
  $("#detailDrawer").classList.add("hidden");
  $("#drawerBody").innerHTML = "";
}
async function guard(fn) { try { await fn(); } catch (error) { toast(error.message, true); } }

const TITLES = {dashboard: "总览", accruals: "发票佣金计提", exceptions: "异常中心", rules: "销售与 SKU 规则"};
const ENTRY_KIND = {ci: "CI 发货计提", refund: "退款冲减", signing_reversal: "签约费冲回"};
const ORDER_KIND = {first: "首包", reorder: "Reorder"};
const state = {tab: "dashboard", period: null, meta: {staff: [], periods: []}, accrualPage: 1, accrualPages: 0,
  exceptionPage: 1, exceptionPages: 0, rowMap: new Map(), staffRules: [], staffDirectory: [], skuRules: []};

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
  element.textContent = refreshed?.refreshed_at ? `已同步 ${dateTime(refreshed.refreshed_at)} · CI ${refreshed.ci_count} 条 · 退款 ${refreshed.refund_count} 条` : "";
  element.hidden = !element.textContent;
}

async function loadMeta() {
  const meta = await api("/api/finance/meta");
  state.meta = meta;
  state.period = state.period || meta.current;
  $("#globalPeriod").value = state.period;
  const selected = $("#accrualStaff").value;
  $("#accrualStaff").innerHTML = '<option value="">全部销售</option>' + staffOptions(selected);
}
async function activate(tab) {
  state.tab = tab;
  $$(".nav-item").forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  $$(".tab-panel").forEach(panel => panel.classList.toggle("active", panel.dataset.panel === tab));
  $("#pageTitle").textContent = TITLES[tab];
  $("#periodPicker").classList.toggle("hidden", tab === "rules");
  $("#btnRefresh").classList.toggle("hidden", tab === "rules");
  $("#btnSyncAll").classList.toggle("hidden", tab === "rules");
  history.replaceState(null, "", `#${tab}`);
  await guard(loadCurrent);
}
async function loadCurrent() {
  if (state.tab === "dashboard") return loadDashboard();
  if (state.tab === "accruals") return loadAccruals();
  if (state.tab === "exceptions") return loadExceptions();
  const tab = $("[data-rule-tab].active")?.dataset.ruleTab || "staff";
  return showRuleTab(tab);
}

async function loadDashboard() {
  const period = state.period, data = await api(`/api/finance/overview?${qs({period})}`);
  if (state.period !== period) return;
  const tiles = [
    ["有效计提 CI", fmt(data.ci_count, 0), ""],
    ["发货计提", groupedMoney(data.totals, "shipment_amount"), "accent"],
    ["退款冲减", groupedMoney(data.totals, "refund_amount"), data.totals.some(row => row.refund_amount) ? "warn" : ""],
    ["净计提", groupedMoney(data.totals, "net_amount"), "accent"],
    ["签约费净额", groupedMoney(data.signing, "net"), ""],
    ["待处理异常", fmt(data.issue_count, 0), data.issue_count ? "warn" : ""],
  ];
  $("#dashboardTiles").innerHTML = tiles.map(([label, value, style]) => `<div class="tile ${style}"><div class="label">${esc(label)}</div><div class="value ${String(value).length > 18 ? "small" : ""}">${esc(value)}</div></div>`).join("");
  setStatus("#dashboardFreshness", data.refreshed);
  const rows = data.staff.map(row => `<tr><td><button class="btn btn-mini" data-action="filter-staff" data-id="${esc(row.staff_id)}">${esc(row.staff_name)}</button></td>
    <td class="num">${fmt(row.ci_count, 0)}</td><td class="num">${money(row.shipment_amount, row.currency)}</td><td class="num">${money(row.refund_amount, row.currency)}</td>
    <td class="num strong">${money(row.net_amount, row.currency)}</td><td class="num">${fmt(row.issue_count, 0)}</td></tr>`).join("");
  $("#dashboardStaff").innerHTML = `<thead><tr><th>销售</th><th class="num">有效 CI</th><th class="num">发货计提</th><th class="num">退款冲减</th><th class="num">净计提</th><th class="num">异常</th></tr></thead><tbody>${rows || emptyRow(6, "本月暂无计提记录")}</tbody>`;
}

async function loadAccruals() {
  const period = state.period, requested = state.accrualPage, staff = $("#accrualStaff").value, kind = $("#accrualKind").value;
  $("#accrualsTable").innerHTML = `<tbody>${emptyRow(9, "正在同步 CI 与退款…")}</tbody>`;
  const data = await api("/api/finance/accruals?" + qs({period, page: requested, staff_id: staff, kind}));
  if (state.period !== period || state.accrualPage !== requested || $("#accrualStaff").value !== staff || $("#accrualKind").value !== kind) return;
  state.accrualPage = data.page; state.accrualPages = data.pages;
  const items = registerRows(data.items);
  $("#accrualCount").textContent = `共 ${data.total} 条`;
  $("#accrualPage").textContent = `第 ${data.pages ? data.page : 0} / ${data.pages} 页`;
  $('[data-action="accruals-prev"]').disabled = data.page <= 1;
  $('[data-action="accruals-next"]').disabled = data.page >= data.pages;
  setStatus("#accrualFreshness", data.refreshed);
  const rows = items.map(row => `<tr><td>${entryKindTag(row.entry_kind)}</td>
    <td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.ci_no || row.data.cn_no || row.source_id)}</button><div class="tiny">${esc(row.order_name || row.order_id)}</div></td>
    <td>${kindTag(row.order_kind)}</td><td>${esc(row.staff_name || "—")}</td><td>${dateTime(row.occurred_at)}</td>
    <td class="num">${money(row.base_amount, row.currency)}</td><td class="num strong">${money(row.commission_amount, row.currency)}</td>
    <td class="num">${row.signing_fee ? money(row.signing_fee, row.signing_currency) : "—"}</td>
    <td>${row.issues.length ? `<span class="tag warn" title="${esc(row.issues.join("；"))}">${row.issues.length} 项异常</span>` : `<span class="tag ok">${row.entry_kind === "ci" ? "已计提" : "已冲减"}</span>`}</td></tr>`).join("");
  $("#accrualsTable").innerHTML = `<thead><tr><th>类型</th><th>CI / 来源与订单</th><th>首复购</th><th>销售</th><th>创建时间</th><th class="num">计提基数</th><th class="num">商品佣金</th><th class="num">签约费</th><th>状态</th></tr></thead><tbody>${rows || emptyRow(9, "本月暂无计提或退款记录")}</tbody>`;
}

function kitReviewBox(row) {
  const check = row.data.kit_check;
  if (!check?.code || !row.issues.includes("首包配置待复核")) return "";
  return `<div class="review-box"><strong>首包配置复核</strong><p class="tiny">批准后仍需保留当前 SKU 差异快照；新模板版本会要求重新复核。</p><div class="review-actions">
    <label>结论<select id="kitResolution" class="input">${check.code === "kit_scope_review" ? '<option value="non_kit">确认无需套装校验</option>' : ""}<option value="special">批准按特殊首包计提</option></select></label>
    <label>复核备注<input id="kitReviewNote" class="input" placeholder="必填，记录判断依据" /></label>
    <button class="btn btn-mini btn-primary" data-action="review-kit" data-id="${esc(row.entry_id)}" data-order="${esc(row.order_id)}" data-code="${esc(check.code)}" data-review-action="resolve">批准并保存</button>
    <button class="btn btn-mini" data-action="review-kit" data-id="${esc(row.entry_id)}" data-order="${esc(row.order_id)}" data-code="${esc(check.code)}" data-review-action="ignore">复核不通过</button></div></div>`;
}
function openEntry(id) {
  const row = state.rowMap.get(id);
  if (!row) return;
  const info = [["记录类型", ENTRY_KIND[row.entry_kind] || row.entry_kind], ["期间", row.period], ["订单", row.order_name || row.order_id],
    ["CI / Credit Note", row.ci_no || row.data.cn_no || "—"], ["销售", row.staff_name || "—"], ["首复购", ORDER_KIND[row.order_kind] || "—"],
    ["创建时间", dateTime(row.occurred_at)], ["门店", row.data.store_name || "—"], ["原币", row.currency || "—"],
    ["计提基数", money(row.base_amount, row.currency)], ["费率", row.rate === null ? "—" : `${fmt(row.rate * 100)}%`],
    ["商品佣金", money(row.commission_amount, row.currency)], ["签约费", row.signing_fee ? money(row.signing_fee, row.signing_currency) : "—"],
    ["规则版本", row.rule_version || "—"]].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div>${esc(value)}</div></div>`).join("");
  const lines = (row.data.lines || []).map(line => `<tr><td>${esc(line.sku || "—")}<div class="tiny">${esc(line.title || "")}</div></td><td class="num">${fmt(line.qty)}</td>
    <td class="num">${money(line.amount, row.currency)}</td><td>${line.included ? '<span class="tag ok">计佣</span>' : '<span class="tag">不计</span>'}</td><td class="tiny">${esc(line.order_line_id || "—")}</td></tr>`).join("");
  const differences = (row.data.kit_check?.differences || []).map(line => `<tr><td>${esc(line.sku)}</td><td class="num">${fmt(line.expected)}</td><td class="num">${fmt(line.actual)}</td></tr>`).join("");
  const refundInfo = row.entry_kind === "refund" ? `<div class="drawer-section info-grid">
    ${[["退款 SKU", row.data.refund_sku], ["原 SKU", row.data.original_sku], ["匹配方式", row.data.match_method], ["冲减比例", row.data.ratio === undefined ? "—" : fmt(row.data.ratio * 100) + "%"],
      ["原 CI 台账", row.data.original_ci_entry_id], ["原订单行", row.data.original_order_line_id]].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div class="wrap">${esc(value || "—")}</div></div>`).join("")}</div>` : "";
  openDrawer(row.ci_no || row.data.cn_no || row.order_name || "计提详情", `<div class="drawer-section"><div class="info-grid">${info}</div>
    <button class="btn btn-mini" data-action="open-commission" data-id="${esc(row.commission_id)}">查看订单与销售完整台账</button></div>
    ${row.issues.length ? `<div class="drawer-section">${issueTags(row.issues)}</div>` : ""}${refundInfo}${kitReviewBox(row)}
    ${differences ? `<div class="drawer-section"><h3>首包数量差异</h3><div class="table-wrap"><table><thead><tr><th>SKU</th><th class="num">要求</th><th class="num">订单</th></tr></thead><tbody>${differences}</tbody></table></div></div>` : ""}
    ${lines ? `<div class="drawer-section"><h3>CI 商品明细</h3><div class="table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">数量</th><th class="num">折后金额</th><th>计佣</th><th>原订单行 ID</th></tr></thead><tbody>${lines}</tbody></table></div></div>` : ""}`);
}

async function openCommission(id) {
  const data = await api(`/api/finance/commissions/${encodeURIComponent(id)}`);
  const entries = registerRows(data.entries);
  const rows = entries.map(row => `<tr><td>${entryKindTag(row.entry_kind)}</td><td>${esc(row.period)}</td><td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.ci_no || row.data.cn_no || row.source_id)}</button></td>
    <td class="num">${money(row.base_amount, row.currency)}</td><td class="num">${money(row.commission_amount, row.currency)}</td><td class="num">${row.signing_fee ? money(row.signing_fee, row.signing_currency) : "—"}</td>
    <td>${row.issues.length ? `<span class="tag warn">${row.issues.length} 项异常</span>` : '<span class="tag ok">正常</span>'}</td></tr>`).join("");
  openDrawer(`${data.order_name || data.order_id} · ${data.staff_name}`, `<div class="drawer-section info-grid">
    ${[["订单", data.order_name || data.order_id], ["销售", data.staff_name], ["首复购", ORDER_KIND[data.order_kind] || "—"], ["原订单日期", dateTime(data.order_date)], ["台账 ID", data.commission_id]].map(([label, value]) => `<div class="info-item"><label>${esc(label)}</label><div class="wrap">${esc(value || "—")}</div></div>`).join("")}</div>
    <div class="drawer-section"><p class="card-sub">正向 CI 与负向退款均保留原记录；净额由台账汇总，不修改历史计提。</p><div class="table-wrap"><table><thead><tr><th>类型</th><th>期间</th><th>来源</th><th class="num">基数</th><th class="num">商品佣金</th><th class="num">签约费</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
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
  const period = state.period, page = state.exceptionPage, type = $("#exceptionType").value, q = $("#exceptionSearch").value.trim();
  const data = await api(`/api/finance/exceptions?${qs({period, page, type, q})}`);
  if (state.period !== period || state.exceptionPage !== page || $("#exceptionType").value !== type || $("#exceptionSearch").value.trim() !== q) return;
  state.exceptionPages = data.pages; state.exceptionTotal = data.total;
  const items = registerRows(data.items);
  $("#exceptionsCount").textContent = `共 ${data.total} 条`;
  $("#exceptionsPage").textContent = `第 ${data.pages ? data.page : 0} / ${data.pages} 页`;
  $('[data-action="exceptions-prev"]').disabled = data.page <= 1;
  $('[data-action="exceptions-next"]').disabled = data.page >= data.pages;
  setStatus("#exceptionFreshness", data.refreshed);
  const rows = items.map(row => `<tr><td>${entryKindTag(row.entry_kind)}</td><td><button class="btn btn-mini" data-action="open-entry" data-id="${esc(row.entry_id)}">${esc(row.order_name || row.order_id)}</button><div class="tiny">${esc(row.ci_no || row.data.cn_no || "—")}</div></td>
    <td>${esc(row.staff_name || "—")}</td><td><details class="issue-details"><summary>${row.issues.length} 项原因</summary><ul>${row.issues.map(issue => `<li>${esc(issue)}</li>`).join("")}</ul></details></td><td>${dateTime(row.occurred_at)}</td></tr>`).join("");
  $("#exceptionsTable").innerHTML = `<thead><tr><th>来源</th><th>订单 / 单据</th><th>销售</th><th>异常原因</th><th>创建时间</th></tr></thead><tbody>${rows || emptyRow(5, "本月暂无异常")}</tbody>`;
}

async function loadStaffRules() {
  const data = await api("/api/finance/rules/staff");
  state.staffRules = data.items; state.staffDirectory = data.directory;
  const rows = [...data.items].sort((a, b) => a.staff_name.localeCompare(b.staff_name)).map(rule => `<tr><td class="strong">${esc(rule.staff_name)}<div class="tiny">${esc(rule.staff_id)}</div></td>
    <td class="num">${fmt(rule.starter_rate * 100)}%</td><td class="num">${fmt(rule.reorder_rate * 100)}%</td><td class="num">${money(rule.signing_fee, rule.signing_fee_currency)}</td>
    <td>${rule.effective_from ? esc(rule.effective_from) : "首版"}</td><td><span class="tag ${rule.configured ? "ok" : ""}">${rule.configured ? "已配置" : "预置规则"}</span></td>
    <td><div class="row-actions"><button class="btn btn-mini" data-action="edit-staff-rule" data-id="${esc(rule.staff_id)}">编辑</button><button class="btn btn-mini" data-action="staff-rule-history" data-id="${esc(rule.staff_id)}">变更记录</button></div></td></tr>`).join("");
  $("#staffRulesTable").innerHTML = `<thead><tr><th>销售</th><th class="num">首包比例</th><th class="num">Reorder 比例</th><th class="num">签约费</th><th>生效日期</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows || emptyRow(7)}</tbody>`;
}
function openStaffRule(rule) {
  const current = rule || {}, configured = new Set(state.staffRules.map(item => item.staff_id));
  const options = state.staffDirectory.filter(person => !configured.has(person.staff_id) || person.staff_id === current.staff_id)
    .map(person => `<option value="${esc(person.staff_id)}" ${person.staff_id === current.staff_id ? "selected" : ""}>${esc(person.name)}</option>`).join("");
  const currencies = selected => ["EUR", "USD", selected].filter((value, index, array) => value && array.indexOf(value) === index).map(value => `<option ${value === selected ? "selected" : ""}>${esc(value)}</option>`).join("");
  openDrawer(rule ? `${current.staff_name} · 编辑费率` : "新增人员费率", `<form id="staffRuleForm" class="form-grid">
    ${rule ? `<input name="staff_id" type="hidden" value="${esc(current.staff_id)}" />` : `<label class="span-2">CRM 销售<select name="staff_id" class="input" required><option value="">请选择</option>${options}</select></label>`}
    <label>首包佣金比例（%）<input name="starter_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? current.starter_rate * 100 : ""}" required /></label>
    <label>Reorder 比例（%）<input name="reorder_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? current.reorder_rate * 100 : ""}" required /></label>
    <label>新店签约费<input name="signing_fee" class="input" type="number" min="0" step="0.01" value="${rule ? current.signing_fee : 0}" required /></label>
    <label>签约费币种<select name="signing_fee_currency" class="input">${currencies(current.signing_fee_currency || "EUR")}</select></label>
    <label>费率生效日期<input name="effective_from" class="input" type="date" value="${esc(current.effective_from || "")}" /><span class="tiny">留空表示保存时生效；历史计提优先使用原快照</span></label>
    <label class="span-2">备注<textarea name="note" class="input">${esc(current.note || "")}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button><button class="btn" type="button" data-action="close-drawer">取消</button></div></form>`);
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
  const rows = data.items.map(change => `<tr><td>${dateTime(change.created_at)}</td><td>${esc(change.actor)}</td><td>${esc(change.after.effective_from || "保存时")}</td>
    <td>${rate(change.before?.starter_rate)} → ${rate(change.after.starter_rate)}<div class="tiny">Reorder ${rate(change.before?.reorder_rate)} → ${rate(change.after.reorder_rate)}</div></td>
    <td>${money(change.before?.signing_fee, change.before?.signing_fee_currency)} → ${money(change.after.signing_fee, change.after.signing_fee_currency)}</td><td class="wrap">${esc(change.after.note || "—")}</td></tr>`).join("");
  openDrawer("人员费率变更记录", `<div class="drawer-section table-wrap"><table><thead><tr><th>修改时间</th><th>操作人</th><th>生效日期</th><th>费率变化</th><th>签约费变化</th><th>备注</th></tr></thead><tbody>${rows || emptyRow(6)}</tbody></table></div>`);
}

async function loadSkuRules() {
  const data = await api("/api/sku-rules"); state.skuRules = data.items;
  const rows = data.items.map((rule, index) => `<tr><td class="strong">${esc(rule.sku_key)}</td><td>${esc(rule.match_type)}</td><td>${esc(rule.category)}</td><td>${esc(rule.kit_role)}</td>
    <td><select class="input" data-sku-index="${index}"><option value="1" ${rule.commissionable ? "selected" : ""}>计佣</option><option value="0" ${!rule.commissionable ? "selected" : ""}>不计佣</option></select></td>
    <td class="wrap">${esc(rule.note || "")}</td><td><button class="btn btn-mini" data-action="save-sku" data-index="${index}">保存</button></td></tr>`).join("");
  $("#skuRulesTable").innerHTML = `<thead><tr><th>SKU / 前缀</th><th>匹配</th><th>分类</th><th>首包角色</th><th>计佣</th><th>说明</th><th>操作</th></tr></thead><tbody>${rows}</tbody>`;
}
async function saveSku(index) {
  const rule = state.skuRules[index], select = $(`[data-sku-index="${index}"]`);
  await api("/api/finance/rules/skus", {method: "POST", body: {sku_key: rule.sku_key, commissionable: Number(select.value)}});
  toast("SKU 规则已保存"); await loadSkuRules();
}
async function loadKits() {
  const data = await api("/api/finance/rules/kits");
  $("#kitRules").innerHTML = `<p class="card-sub">规则版本 ${esc(data.policy)} · 适用渠道 ${esc(data.channel)} · 英文、法文折页分别要求各 1 件</p><div class="kit-grid">
    ${Object.entries(data.templates).map(([name, skus]) => `<div class="drawer-section"><h3>${esc(name)}</h3><div class="table-wrap"><table><thead><tr><th>SKU</th><th class="num">数量</th></tr></thead><tbody>${Object.entries(skus).map(([sku, qty]) => `<tr><td>${esc(sku)}</td><td class="num">${fmt(qty, 0)}</td></tr>`).join("")}</tbody></table></div></div>`).join("")}</div>`;
}
async function loadAliases() {
  const data = await api("/api/finance/rules/refund-aliases");
  const rows = data.items.map(item => `<tr><td class="strong">${esc(item.refund_sku)}</td><td>${esc(item.crm_sku)}</td></tr>`).join("");
  $("#aliasRulesTable").innerHTML = `<thead><tr><th>退款旧 SKU</th><th>CRM 商品 SKU</th></tr></thead><tbody>${rows || emptyRow(2)}</tbody>`;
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
  const row = state.rowMap.get(button.dataset.id), note = $("#kitReviewNote")?.value.trim() || "";
  if (!note) throw new Error("请填写复核备注");
  await api(`/api/finance/orders/${encodeURIComponent(button.dataset.order)}/review`, {method: "POST", body: {
    code: button.dataset.code, action: button.dataset.reviewAction, resolution: $("#kitResolution")?.value || null, note, kit_check: row.data.kit_check,
  }});
  closeDrawer(); toast("首包复核结果已保存"); await loadCurrent();
}

async function syncAllHistory() {
  const scope = await api("/api/finance/history");
  if (!window.confirm(`将逐月重算 ${scope.start} 至 ${scope.end}，共 ${scope.periods.length} 个月。只写本地计提台账，不修改 CRM；是否继续？`)) return;
  const buttons = [$("#btnRefresh"), $("#btnSyncAll")];
  buttons.forEach(button => { button.disabled = true; });
  try {
    for (let index = 0; index < scope.periods.length; index++) {
      const period = scope.periods[index];
      $("#btnSyncAll").textContent = `历史同步 ${index + 1}/${scope.periods.length}`;
      try {
        await api("/api/finance/refresh", {method: "POST", body: {period}});
      } catch (error) {
        throw new Error(`历史同步在 ${period} 中断：${error.message}；已完成月份仍保留`);
      }
    }
    toast(`全部历史同步完成，共 ${scope.periods.length} 个月`);
    await loadCurrent();
  } finally {
    buttons.forEach(button => { button.disabled = false; });
    $("#btnSyncAll").textContent = "同步全部历史";
  }
}

document.addEventListener("click", event => {
  const ruleTab = event.target.closest("[data-rule-tab]");
  if (ruleTab) { guard(() => showRuleTab(ruleTab.dataset.ruleTab)); return; }
  const element = event.target.closest("[data-action]");
  if (!element) return;
  const action = element.dataset.action;
  if (action === "close-drawer") { closeDrawer(); return; }
  guard(async () => {
    if (action === "open-entry") return openEntry(element.dataset.id);
    if (action === "open-commission") return openCommission(element.dataset.id);
    if (action === "filter-staff") {
      if (![...$("#accrualStaff").options].some(option => option.value === element.dataset.id)) {
        $("#accrualStaff").insertAdjacentHTML("beforeend", `<option value="${esc(element.dataset.id)}">未分配</option>`);
      }
      $("#accrualStaff").value = element.dataset.id; state.accrualPage = 1; return activate("accruals");
    }
    if (action === "accruals-prev") { state.accrualPage--; return loadAccruals(); }
    if (action === "accruals-next") { state.accrualPage++; return loadAccruals(); }
    if (action === "exceptions-prev") { state.exceptionPage--; return loadExceptions(); }
    if (action === "exceptions-next") { state.exceptionPage++; return loadExceptions(); }
    if (action === "load-exceptions") { state.exceptionPage = 1; return loadExceptions(); }
    if (action === "export-period") return exportPeriod();
    if (action === "new-staff-rule") return openStaffRule();
    if (action === "edit-staff-rule") return openStaffRule(state.staffRules.find(rule => rule.staff_id === element.dataset.id));
    if (action === "staff-rule-history") return openStaffRuleHistory(element.dataset.id);
    if (action === "save-sku") return saveSku(Number(element.dataset.index));
    if (action === "review-kit") return reviewKit(element);
  });
});
document.addEventListener("submit", event => {
  if (!["staffRuleForm", "aliasForm"].includes(event.target.id)) return;
  event.preventDefault();
  guard(() => event.target.id === "staffRuleForm" ? saveStaffRule(event.target) : saveAlias(event.target));
});
$$(".nav-item").forEach(button => button.addEventListener("click", () => guard(() => activate(button.dataset.tab))));
$("#globalPeriod").addEventListener("change", () => guard(async () => {
  if (!$("#globalPeriod").value) { $("#globalPeriod").value = state.period; return; }
  state.period = $("#globalPeriod").value; state.accrualPage = 1; state.exceptionPage = 1; await loadCurrent();
}));
$("#btnRefresh").addEventListener("click", () => guard(async () => {
  await api("/api/finance/refresh", {method: "POST", body: {period: state.period}});
  toast("已同步：所选月份的 CI 与退款已重新计算");
  await loadCurrent();
}));
$("#btnSyncAll").addEventListener("click", () => guard(syncAllHistory));
$("#accrualStaff").addEventListener("change", () => guard(() => { state.accrualPage = 1; return loadAccruals(); }));
$("#accrualKind").addEventListener("change", () => guard(() => { state.accrualPage = 1; return loadAccruals(); }));
$("#exceptionType").addEventListener("change", () => guard(() => { state.exceptionPage = 1; return loadExceptions(); }));
$("#exceptionSearch").addEventListener("keydown", event => { if (event.key === "Enter") guard(() => { state.exceptionPage = 1; return loadExceptions(); }); });
$("#drawerOverlay").addEventListener("click", closeDrawer);
document.addEventListener("keydown", event => { if (event.key === "Escape") closeDrawer(); });

(async function init() {
  state.period = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
  $("#globalPeriod").value = state.period;
  await guard(loadMeta);
  const requested = location.hash.slice(1), tab = ["settlements", "orders"].includes(requested) ? "accruals" : requested;
  await guard(() => activate(Object.hasOwn(TITLES, tab) ? tab : "dashboard"));
})();

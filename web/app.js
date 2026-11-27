/* CRM 财务佣金结算：原生 JS，所有金额与状态均来自同源财务 API。 */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt = (v, d = 2) => v === null || v === undefined || v === "" ? "—" : Number(v).toLocaleString("en-US", {minimumFractionDigits: 0, maximumFractionDigits: d});
const money = (v, c = "") => `${fmt(v)}${c ? " " + esc(c) : ""}`;
const dateText = v => {
  if (!v) return "—";
  if (/^\d{4}-\d{2}-\d{2}/.test(String(v))) return String(v).slice(0, 10);
  const n = Number(v);
  if (!Number.isFinite(n) || !n) return esc(v);
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleDateString("zh-CN",{timeZone:"Asia/Shanghai"});
};
const dateTime = v => {
  if (!v) return "—";
  const n = Number(v);
  return Number.isFinite(n) && n ? new Date(n < 1e12 ? n * 1000 : n).toLocaleString("zh-CN", {hour12:false,timeZone:"Asia/Shanghai"}) : esc(v);
};
const qs = obj => {
  const p = new URLSearchParams();
  Object.entries(obj).forEach(([k,v]) => { if (v !== "" && v !== null && v !== undefined) p.set(k,v); });
  return p.toString();
};
async function api(path, options = {}) {
  const response = await fetch(path, {headers:{"Content-Type":"application/json"}, ...options,
    body: options.body ? JSON.stringify(options.body) : undefined});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
let toastTimer;
function toast(message, error = false) {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast${error ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4200);
}
function emptyRow(cols, text = "暂无数据") { return `<tr><td colspan="${cols}" class="empty">${esc(text)}</td></tr>`; }
function parseJSON(value, fallback = {}) { try { return JSON.parse(value || ""); } catch { return fallback; } }

const STATUS = {preview:"实时预览",draft:"旧草稿", confirmed:"已确认", locked:"已锁定", paid:"已支付"};
const KIND = {first:"首包", reorder:"Reorder", after_sales:"售后单", after_sales_order:"售后单", test:"测试单", test_order:"测试单"};
const EXCEPTIONS = {
  kit_review:"首包配置异常", payment_conflict:"付款状态冲突", missing_paid_at:"缺少最终回款日期",
  refund_unallocated:"退款未分摊到 SKU", discount_missing:"折扣金额未同步", missing_currency:"缺订单币种", missing_line_amount:"缺计佣商品单价或数量", missing_staff:"缺销售顾问",
  missing_rate:"销售未绑定费率", missing_customer:"订单缺客户", unknown_sku:"SKU 未归类",
  no_commissionable:"无计佣主品", test_order:"测试单", after_sales_order:"售后单不计正佣金",
  cancelled_order:"已取消订单", zero_commission:"零佣金", negative_balance:"负余额结转"
};
const EXCEPTION_GROUPS = {order:"订单与商品",rules:"人员与结算规则",payments:"回款待核对",refunds:"退款与调整"};
const TITLES = {
  dashboard:"总览",
  settlements:"月度结算",
  orders:"订单佣金",
  exceptions:"异常中心",
  rules:"计佣规则"
};
const state = {tab:"dashboard", period:null, meta:{staff:[],periods:[]},
  orderPage:1, orderSize:50, exceptionPage:1, exceptionSize:30, trendCurrency:"USD"};

function kindTag(kind, orderType) {
  if (orderType === "after_sales_order" || kind === "after_sales") return `<span class="tag after-sales">售后单</span>`;
  if (orderType === "test_order" || kind === "test") return `<span class="tag">测试单</span>`;
  return `<span class="tag ${kind === "first" ? "first" : "reorder"}">${esc(KIND[kind] || kind || "—")}</span>`;
}
function exceptionTags(codes) {
  return (codes || []).slice(0,3).map(e => {
    const code = typeof e === "string" ? e : e.code;
    const label = typeof e === "string" ? (EXCEPTIONS[code] || code) : (e.message || EXCEPTIONS[code] || code);
    return `<span class="tag warn" title="${esc(code)}">${esc(label)}</span>`;
  }).join(" ");
}
function staffOptions(selected = "") {
  return (state.meta.staff || []).map(s => `<option value="${esc(s.staff_id)}" ${s.staff_id === selected ? "selected" : ""}>${esc(s.name || s.staff_id)}</option>`).join("");
}
function batchActions(b, detail = false) {
  if (b.status==="preview") {
    const attrs=`data-period="${esc(b.period)}" data-staff="${esc(b.staff_id)}" data-currency="${esc(b.currency)}"`;
    return `<div class="row-actions"><button class="btn btn-mini" data-action="open-preview-orders" ${attrs}>订单明细</button><button class="btn btn-mini btn-primary" data-action="confirm-preview" data-version="${b.preview_version}" ${attrs} ${b.can_confirm?"":"disabled"}>确认批次</button></div>`;
  }
  const buttons = [`<button class="btn btn-mini" data-action="open-batch" data-id="${b.batch_id}">详情</button>`];
  if (b.status === "confirmed") buttons.push(`<button class="btn btn-mini" data-action="batch-action" data-id="${b.batch_id}" data-batch-action="lock">锁定</button>`);
  if (b.status === "locked") buttons.push(`<button class="btn btn-mini btn-primary" data-action="batch-action" data-id="${b.batch_id}" data-batch-action="pay">登记支付</button>`);
  if (detail) return buttons.join("");
  return `<div class="row-actions">${buttons.join("")}</div>`;
}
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
async function guard(fn) { try { await fn(); } catch (e) { toast(e.message, true); } }

async function loadMeta() {
  const current = new Date().toISOString().slice(0,7);
  const m = await api("/api/finance/meta");
  state.meta = m;
  const valid = (m.periods || []).filter(p => p <= current);
  state.period = state.period || m.current || valid[0] || current;
  $("#globalPeriod").value = state.period;
  ["#settlementStaff", "#orderStaff"].forEach(id => {
    const selected=$(id).value;
    $(id).innerHTML = '<option value="">全部销售</option>' + staffOptions(selected);
  });
}
async function activate(tab) {
  state.tab = tab;
  $$(".nav-item").forEach(b => {
    const active=b.dataset.tab === tab;
    b.classList.toggle("active", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  $$(".tab-panel").forEach(p => p.classList.toggle("active", p.dataset.panel === tab));
  $("#pageTitle").textContent = TITLES[tab];
  $("#periodLabel").textContent = tab==="orders" ? "下单月" : "结算月";
  $("#periodPicker").classList.toggle("hidden", tab==="rules");
  history.replaceState(null, "", `#${tab}`);
  await guard(loadCurrent);
  requestPreview();
}
async function loadCurrent() {
  if (state.tab === "dashboard") return loadDashboard();
  if (state.tab === "settlements") return loadSettlements();
  if (state.tab === "orders") return loadOrders();
  if (state.tab === "exceptions") return loadExceptions();
  if (state.tab === "rules") {
    const current = $("[data-rule-tab].active")?.dataset.ruleTab;
    if (current === "fx") return loadFx();
    return loadStaffRules();
  }
}

function freshness(meta, sourceError = null) {
  const error = sourceError || meta?.error;
  if (error) return meta?.refreshed_at ? `更新失败，显示上次结果 · ${error}` : error;
  if (meta?.phase === "ready") return "";
  return meta?.refreshed_at ? "正在更新 · 显示上次结果" : "正在核对订单…";
}

function setStatus(selector, message) {
  const el = $(selector);
  el.textContent = message;
  el.hidden = !message;
}

function renderBatchRows(batches, status = "本期暂无结算记录") {
  if (!batches?.length) return emptyRow(7, status);
  return batches.map(b => {
    const note = b.differences
      ? `<div class="tiny">当前预览 ${money(b.preview_amount,b.currency)}</div>`
      : b.mixed ? '<div class="tiny">本月有多个结算币种，需复核规则</div>'
      : b.missing_fx?.length ? `<div class="tiny">缺汇率 ${esc(b.missing_fx.join("、"))}</div>` : "";
    return `<tr>
      <td><span class="strong">${esc(b.staff_name)}</span></td>
      <td class="num">${fmt(b.order_count,0)}</td>
      <td class="num">${money(b.original_amount,b.currency)}</td><td class="num">${money(b.adjustment_amount,b.currency)}</td>
      <td class="num strong">${money(b.payable_amount,b.currency)}${b.pending_offset > 0 ? `<div class="tiny">结转 ${money(b.pending_offset,b.currency)}</div>` : ""}${note}</td>
      <td><span class="pill ${esc(b.status)}">${esc(STATUS[b.status] || b.status)}</span></td>
      <td>${batchActions(b)}</td></tr>`;
  }).join("");
}

function renderTrend() {
  const trend = state.trend || [];
  const control = $("#trendCurrency");
  const currency = state.trendCurrency;
  const currencies = [...new Set(["USD",currency,...trend.flatMap(month=>Object.keys(month.amounts))])].sort();
  if ([...control.options].map(x=>x.value).join(",") !== currencies.join(",")) {
    control.innerHTML = currencies.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join("");
  }
  control.value = currency;
  const data = trend.map(d=>({...d,value:d.amounts[currency] ?? (d.source==="crm"?0:null)}));
  const known = data.filter(x=>x.value!==null).length;
  const failed = data.some(x=>x.error);
  setStatus("#trendStatus", failed ? "部分月份更新失败" : known && known < data.length ? `已核对 ${known}/${data.length} 个月` : "");
  if (!data.length) {
    $("#trendChart").innerHTML = '<div class="chart-empty">正在加载趋势…</div>';
    return;
  }
  const W=780,H=223,top=23,base=178,left=66,right=20;
  const max=Math.max(...data.map(x=>x.value||0),1);
  const slot=(W-left-right)/data.length;
  const grid=[0,.5,1].map(p=>{
    const y=base-(base-top)*p;
    return `<line class="chart-grid" x1="${left}" y1="${y}" x2="${W-right}" y2="${y}"/><text class="chart-label" x="${left-8}" y="${y+3}" text-anchor="end" font-size="11">${fmt(max*p,0)}</text>`;
  }).join("");
  const bars=data.map((d,i)=>{
    const h=(base-top)*(d.value||0)/max, x=left+i*slot+slot/2;
    const status=d.error?"更新失败":d.source==="batch"?"批次快照":d.stale?"更新中":d.source==="crm"?"已核对":"待计算";
    const label=d.value===null?(d.error?"失败":"待算"):fmt(d.value);
    const title=`${d.period} · ${d.value===null?"":money(d.value,currency)+" · "}${status}`;
    const barClass = d.value===null ? "pending" : d.source==="batch" ? "snapshot" : "";
    return `<g><title>${esc(title)}</title><rect class="chart-bar ${barClass}" x="${x-slot*.27}" y="${base-Math.max(h,2)}" width="${slot*.54}" height="${Math.max(h,2)}" rx="3"/>
      <text class="chart-value" x="${x}" y="${base-h-7}" text-anchor="middle" font-size="10">${esc(label)}</text>
      <text class="chart-label" x="${x}" y="${base+21}" text-anchor="middle" font-size="10">${esc(d.period.slice(2))}</text></g>`;
  }).join("");
  $("#trendChart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="最近十二个月 ${esc(currency)} 可结算商品佣金">${grid}${bars}</svg>`;
}

async function loadDashboard() {
  const period=state.period;
  const d = await api(`/api/finance/overview?${qs({period})}`);
  if (state.period!==period) return;
  const pending=d.pending_refund.items.map(x=>money(x.amount,x.currency)).join(" / ")||"0";
  const grouped=items=>items.filter(x=>x.amount!==0).map(x=>money(x.amount,x.currency)).join(" / ")||"0";
  const tiles=[
    ["可结算订单",fmt(d.eligible.orders,0),""],
    ["可结算商品佣金",d.eligible.orders==null?"—":grouped(d.eligible.items),"accent"],
    ["待处理异常",fmt(d.open_exceptions,0),d.open_exceptions?"warn":""],
    ["待冲减退款",pending,d.pending_refund.count?"warn":""],
  ];
  $("#dashboardTiles").innerHTML=tiles.map(([l,v,c])=>`<div class="tile ${c}"><div class="label">${esc(l)}</div><div class="value ${String(v).length>16?"small":""}">${esc(v)}</div></div>`).join("");
  state.trend=d.trend;
  renderTrend();
}

async function loadSettlements() {
  const period=state.period;
  const status=$("#settlementStatus").value, staff_id=$("#settlementStaff").value;
  const d=await api(`/api/finance/settlements?${qs({period,status,staff_id})}`);
  if (state.period!==period || $("#settlementStatus").value!==status || $("#settlementStaff").value!==staff_id) return;
  $("#settlementCount").textContent=`共 ${d.total} 条`;
  setStatus("#settlementFreshness", freshness(d.preview,d.source_error));
  $("#settlementsTable").innerHTML=`<thead><tr><th>销售</th><th class="num">订单数</th><th class="num">原始应付</th><th class="num">调整</th><th class="num">本期应付</th><th>状态</th><th>操作</th></tr></thead><tbody>${renderBatchRows(d.items,d.preview.refreshed_at?"暂无匹配记录":"暂无结算结果")}</tbody>`;
}

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function usesLivePreview() {return ["dashboard","settlements","exceptions"].includes(state.tab);}
function requestPreview() {
  if (!usesLivePreview()||document.hidden) return;
  if (state.refreshRunning) {
    state.refreshAgain=true;
    return;
  }
  state.refreshRunning=true;
  const period=state.period;
  (async()=>{
    try {
      let lastRender=0;
      while (!document.hidden&&usesLivePreview()&&state.period===period) {
        const result=await api("/api/finance/preview/advance",{method:"POST",body:{period,unassigned:state.tab==="exceptions"}});
        if (state.period!==period||!usesLivePreview()) break;
        const now=Date.now();
        if (!result.again||result.phase?.phase==="ready"||now-lastRender>2250) {
          await guard(loadCurrent);
          lastRender=now;
        }
        if (!result.again) break;
        await pause(result.busy?1200:350);
      }
    } catch (error) {
      if (usesLivePreview()&&state.period===period) toast(error.message,true);
    } finally {
      state.refreshRunning=false;
      if (state.refreshAgain||state.period!==period) {
        state.refreshAgain=false;
        requestPreview();
      }
    }
  })();
}

async function confirmLive(button) {
  button.disabled=true;
  try {
    const result=await api("/api/finance/preview/confirm",{method:"POST",body:{
      period:button.dataset.period,staff_id:button.dataset.staff,version:Number(button.dataset.version),
    }});
    toast("批次已确认");
    await loadSettlements();
    await openBatch(result.batch_id);
  } finally {button.disabled=false;requestPreview();}
}

async function openLiveOrders(button) {
  const period=button.dataset.period,staff_id=button.dataset.staff,currency=button.dataset.currency;
  const d=await api(`/api/finance/preview/orders?${qs({period,staff_id,currency,page:button.dataset.page})}`);
  const attrs=`data-period="${esc(period)}" data-staff="${esc(staff_id)}" data-currency="${esc(currency)}"`;
  const rows=d.items.map(x=>`<tr><td><button class="btn btn-mini" data-action="open-order" data-id="${esc(x.order_id)}">${esc(x.order_name||x.order_id)}</button></td><td>${dateText(x.paid_at)}</td><td class="num">${money(x.commission,x.currency)}</td><td class="num">${money(x.settlement_amount,currency)}</td></tr>`).join("");
  const pager=`<div class="pager"><button class="btn btn-mini" data-action="open-preview-orders" ${attrs} data-page="${d.page-1}" ${d.page<=1?"disabled":""}>上一页</button><span>第 ${d.page} 页 · 共 ${d.total} 笔</span><button class="btn btn-mini" data-action="open-preview-orders" ${attrs} data-page="${d.page+1}" ${d.page*d.size>=d.total?"disabled":""}>下一页</button></div>`;
  const status=freshness(d.preview);
  openDrawer(`${d.summary.staff_name} · ${period}`,`${status ? `<p class="card-sub">${esc(status)}</p>` : ""}<div class="table-wrap"><table><thead><tr><th>订单</th><th>回款日期</th><th class="num">商品佣金</th><th class="num">结算金额</th></tr></thead><tbody>${rows||emptyRow(4)}</tbody></table></div>${pager}`);
}
async function batchAction(id, action) {
  const body = {action};
  if (action === "pay") {
    const ref = prompt("请输入支付编号（必填）", "");
    if (ref === null) return;
    if (!ref.trim()) { toast("支付编号不能为空", true); return; }
    body.payment_ref = ref.trim();
  }
  await api(`/api/finance/settlements/${id}/action`, {method:"POST",body});
  toast(`批次已${action === "confirm" ? "确认" : action === "lock" ? "锁定" : "登记支付"}`);
  if (!$("#detailDrawer").classList.contains("hidden")) await openBatch(id);
  if (state.tab === "settlements") await loadSettlements(); else await loadDashboard();
}
async function openBatch(id) {
  const d = await api(`/api/finance/settlements/${id}`);
  const b = d.batch, fx = parseJSON(b.fx_snapshot,{});
  const html = `<div class="drawer-section"><div class="info-grid">
    ${[["销售",esc(b.staff_name)],["期间",esc(b.period)],["状态",STATUS[b.status]],["原始应付",money(b.original_amount,b.currency)],["调整",money(b.adjustment_amount,b.currency)],["本期应付",money(b.payable_amount,b.currency)],["结转下月",money(b.pending_offset,b.currency)],["支付时间",dateTime(b.paid_at)],["支付编号",esc(b.payment_ref||"—")]].map(([l,v])=>`<div class="info-item"><label>${l}</label><div>${v}</div></div>`).join("")}</div></div>
    <div class="drawer-section"><div class="row-actions">${batchActions(b,true)}</div></div>
    <div class="drawer-section"><h3>汇率快照</h3><div class="table-wrap"><table><thead><tr><th>币种对</th><th class="num">汇率</th><th>汇率日期</th><th>来源</th></tr></thead><tbody>${Object.entries(fx).map(([pair,v])=>`<tr><td>${esc(pair)}</td><td class="num">${fmt(v.rate,6)}</td><td>${esc(v.rate_date||"同币种")}</td><td>${esc(v.source_name)}</td></tr>`).join("")||emptyRow(4)}</tbody></table></div></div>
    <div class="drawer-section"><h3>订单与调整明细</h3><div class="table-wrap"><table><thead><tr><th>订单/调整</th><th>类型</th><th class="num">计佣净额(订单原币)</th><th class="num">商品佣金(订单原币)</th><th class="num">签约费</th><th class="num">结算金额</th><th>回款月</th></tr></thead><tbody>${d.lines.map(l=>{
      const detail=parseJSON(l.detail,{}); const isOrder=l.line_kind==="original";
      return `<tr class="${isOrder?"order-row":""}" ${isOrder?`data-action="open-order" data-id="${esc(l.order_id)}"`:""}><td>${esc(l.order_name)}<div class="tiny">${esc(l.source_batch_id?`来源批次 #${l.source_batch_id}`:l.order_id)}</div></td><td>${isOrder?kindTag(detail.order_kind):`<span class="tag warn">${l.line_kind.startsWith("refund")?"退款冲减":"人工调整"}</span>`}</td><td class="num">${money(l.net_base_usd,detail.source_currency||b.currency)}</td><td class="num">${money(l.commission_usd,detail.source_currency||b.currency)}</td><td class="num">${money(l.signing_fee,detail.signing_fee_currency||b.currency)}</td><td class="num strong">${money(l.amount,l.currency)}</td><td>${esc(l.paid_month||"—")}</td></tr>`;}).join("")||emptyRow(7)}</tbody></table></div></div>
    ${d.allocations?.length?`<div class="drawer-section"><h3>退款冲减分配</h3><div class="table-wrap"><table><thead><tr><th>调整编号</th><th class="num">本次冲减</th><th>时间</th></tr></thead><tbody>${d.allocations.map(a=>`<tr><td>#${a.adjustment_id}</td><td class="num">${money(a.amount,b.currency)}</td><td>${dateTime(a.created_at)}</td></tr>`).join("")}</tbody></table></div></div>`:""}
    <div class="drawer-section"><h3>操作记录</h3><div class="table-wrap"><table><thead><tr><th>时间</th><th>动作</th><th>操作人</th><th>详情</th></tr></thead><tbody>${(d.audit||[]).map(a=>`<tr><td>${dateTime(a.created_at)}</td><td>${esc(a.action)}</td><td>${esc(a.operator)}</td><td class="audit-detail">${esc(a.new_value||"—")}</td></tr>`).join("")||emptyRow(4)}</tbody></table></div></div>`;
  openDrawer(`${b.staff_name} · ${b.period}`,html);
}

async function loadOrders() {
  const kind=$("#orderKind").value, staff_id=$("#orderStaff").value;
  const d = await api(`/api/finance/orders?${qs({page:state.orderPage,period:state.period,q:$("#orderSearch").value.trim(),order_kind:kind,staff_id})}`);
  state.orderTotal = d.total;
  state.orderSize = d.size;
  $("#ordersCount").textContent = kind||staff_id ? "" : `共 ${d.total} 笔`;
  $("#ordersPage").textContent = `第 ${d.page} 页`;
  const rows = d.items.map(o => `<tr>
    <td><button class="btn btn-mini" data-action="open-order" data-id="${esc(o.order_id)}">${esc(o.order_name||o.order_id)}</button></td>
    <td>${kindTag(o.order_kind,o.order_type)}</td>
    <td>${esc(o.staff_name)}</td>
    <td class="num strong">${o.order_kind?money(o.commission_usd,o.currency):"—"}${o.signing_fee?`<div class="tiny">签约费 ${money(o.signing_fee,o.signing_fee_currency)}</div>`:""}</td>
    <td>${esc(o.paid_month||"—")}</td>
    <td><span class="tag ${o.eligible?"ok":""}">${o.eligible?"可结算":!o.order_kind?"不计佣":o.payment_status==="partial"?"部分回款":"暂不可结算"}</span></td>
  </tr>`).join("");
  $("#ordersTable").innerHTML = `<thead><tr><th>订单</th><th>类型</th><th>销售</th><th class="num">应计佣金</th><th>全额回款月</th><th>状态</th></tr></thead><tbody>${rows||emptyRow(6)}</tbody>`;
}
function reviewControl(code) {
  if (code === "kit_review") return `<label>复核结果<select class="input review-resolution"><option value="">请选择</option><option value="4+6">确认 4+6</option><option value="4+11+1">确认 4+11+1</option><option value="special">确认特殊首包</option></select></label>`;
  if (code === "missing_paid_at") return `<label>最终回款日期<input class="input review-resolution" type="date" /></label>`;
  if (code === "unknown_sku") return `<span class="tiny">确认 SKU 边界后批准；请填写判断依据</span>`;
  return "";
}
function reviewBoxes(orderId, exceptions) {
  const reviewable = new Set(["kit_review","missing_paid_at","unknown_sku"]);
  return (exceptions || []).filter(e => reviewable.has(typeof e === "string" ? e : e.code)).map(e => {
    const code = typeof e === "string" ? e : e.code;
    const message = typeof e === "string" ? (EXCEPTIONS[code] || code) : (e.message || EXCEPTIONS[code] || code);
    return `<div class="review-box"><strong>${esc(message)}</strong><div class="review-actions">${reviewControl(code)}<label>复核备注<input class="input review-note" placeholder="必填，记录判断依据" /></label><button class="btn btn-mini btn-primary" data-action="review-order" data-id="${esc(orderId)}" data-code="${esc(code)}" data-review-action="resolve">批准 / 保存</button><button class="btn btn-mini" data-action="review-order" data-id="${esc(orderId)}" data-code="${esc(code)}" data-review-action="ignore">复核不通过</button></div></div>`;
  }).join("");
}
async function openOrder(id) {
  const d = await api(`/api/finance/orders/${encodeURIComponent(id)}?invoices=0`), o = d.order;
  const commissionable = new Set();
  const staffNames = Object.fromEntries((state.meta.staff || []).map(s => [s.staff_id,s.name]));
  const orderTotal = o.total_fcy ?? (o.currency === "USD" ? o.total_usd : null);
  const refundReview = d.commissions.some(c=>c.exceptions?.some(e=>e.code==="refund_unallocated"));
  const paymentStatus = {paid:"已全额回款", partial:"部分回款", review:"待核对", pending:"待回款"}[d.commissions[0]?.payment_status];
  const exclusionReason = o.order_type === "after_sales_order" ? "售后单不产生正佣金"
    : o.order_type === "test_order" ? "测试单不计佣"
    : o.financial_status === "VOIDED" ? "已取消，不计佣" : "";
  d.commissions.forEach(c => (parseJSON(c.detail,{}).line_details||[]).forEach(x=>commissionable.add(x.line_id)));
  const html = `<div class="drawer-section"><div class="info-grid">
    ${[["客户",esc(o.customer_name||"—")],["订单类型",esc(KIND[d.commissions[0]?.order_kind]||KIND[o.order_type]||"—")],["下单日期",dateText(o.created_at)],["订单总额",money(orderTotal,o.currency)],["回款状态",paymentStatus||"—"],["最终回款",dateText(o.paid_at)],["VAT",money(o.taxes_fcy,o.currency)],["运费",money(o.shipping_fcy,o.currency)],["订单折扣",money(o.discount_fcy,o.currency)]].map(([l,v])=>`<div class="info-item"><label>${l}</label><div>${v}</div></div>`).join("")}</div>${exclusionReason?`<div class="tiny">${exclusionReason}</div>`:""}</div>
    <div class="drawer-section"><h3>佣金计算与资格</h3>${d.commissions.map(c=>{
      const pre=c.pre_refund_commission_usd||0;
      return `<div class="formula"><strong>${esc(c.staff_name)} · ${esc(KIND[c.order_kind]||c.order_kind)} ${esc(c.kit_type||"")}</strong><br>
        <code>折后计佣净额 ${money(c.net_base_usd,c.currency)} × ${(Number(c.rate||0)*100).toFixed(2)}% = ${money(pre,c.currency)}</code><br>
        锁定前已扣退款 ${money(c.refund_before_usd,c.currency)} · 当前应计 ${money(c.commission_usd,c.currency)}${c.signing_fee?` · 签约费 ${money(c.signing_fee,c.signing_fee_currency)}`:""}<br>
        ${c.eligible?`<span class="tag ok">${esc(c.paid_month)} 可结算</span>`:`<span class="tag warn">暂不可结算</span>`} ${exceptionTags(c.exceptions)}</div>
        ${reviewBoxes(o.order_id,c.exceptions)}`;}).join("")||'<div class="empty">尚未重算应计佣金</div>'}</div>
    <div class="drawer-section"><h3>订单行与折扣</h3><div class="table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">数量</th><th class="num">金额 ${esc(o.currency||"")}</th><th class="num">折扣 ${esc(o.currency||"")}</th><th class="num">折后 ${esc(o.currency||"")}</th><th>计佣</th><th>销售</th></tr></thead><tbody>${d.lines.map(l=>`<tr><td>${esc(l.sku||"—")}<div class="tiny">${esc(l.title||"")}</div></td><td class="num">${fmt(l.qty,0)}</td><td class="num">${fmt(l.gross_order_currency)}</td><td class="num">${fmt(l.discount_order_currency)}</td><td class="num">${fmt(l.net_order_currency)}</td><td>${commissionable.has(l.line_id)?'<span class="tag ok">计佣</span>':'<span class="tag">不计</span>'}</td><td>${esc(staffNames[l.consultant_id]||l.consultant_id||"—")}</td></tr>`).join("")||emptyRow(7)}</tbody></table></div></div>
    ${d.refunds.length ? `<div class="drawer-section"><h3>退款明细</h3><div class="table-wrap"><table>
      <thead><tr><th>退款单</th><th>商品</th><th class="num">数量</th><th class="num">退款金额</th><th>日期</th></tr></thead>
      <tbody>${d.refunds.map(r=>`<tr><td>${esc(r.cn_no||"—")}</td><td>${esc(r.sku||r.description||"—")}</td><td class="num">${fmt(r.qty)}</td><td class="num">${r.refund_amount==null?"—":money(r.refund_amount,o.currency)}</td><td>${dateText(r.created_at)}</td></tr>`).join("")}</tbody>
    </table></div></div>` : ""}
    ${d.reviews.length?`<div class="drawer-section"><h3>复核留痕</h3><div class="table-wrap"><table><thead><tr><th>异常</th><th>结论</th><th>备注</th><th>操作人 / 时间</th></tr></thead><tbody>${d.reviews.map(r=>`<tr><td>${esc(EXCEPTIONS[r.review_type]||r.review_type)}</td><td>${r.decision==="approved"?"已批准":"不通过"}</td><td class="wrap">${esc(r.note||"—")}</td><td>${esc(r.reviewed_by)}<div class="tiny">${dateTime(r.reviewed_at)}</div></td></tr>`).join("")}</tbody></table></div></div>`:""}
    <div class="drawer-section"><h3>所在结算批次</h3><div class="table-wrap"><table><thead><tr><th>期间</th><th>销售</th><th>类型</th><th class="num">金额</th><th>状态</th><th></th></tr></thead><tbody>${d.batches.map(b=>`<tr><td>${esc(b.period)}</td><td>${esc(b.staff_name)}</td><td>${esc(b.line_kind)}</td><td class="num">${money(b.amount,b.currency)}</td><td><span class="pill ${b.status}">${STATUS[b.status]}</span></td><td><button class="btn btn-mini" data-action="open-batch" data-id="${b.batch_id}">查看批次</button></td></tr>`).join("")||emptyRow(6,"尚未进入结算批次")}</tbody></table></div></div>
    ${refundReview ? `<details class="drawer-section"><summary>人工冲减</summary>
      <div class="review-box"><div class="review-actions">
        <label>冲减金额<input id="manualAdjustmentAmount" class="input" type="number" min="0.01" step="0.01" /></label>
        <label>影响月份<input id="manualAdjustmentMonth" class="input" type="month" value="${esc(state.period)}" /></label>
        <label>销售<select id="manualAdjustmentStaff" class="input"><option value="">按订单判断</option>${d.commissions.map(c=>`<option value="${esc(c.staff_id)}">${esc(c.staff_name)}</option>`).join("")}</select></label>
        <label>原因<input id="manualAdjustmentReason" class="input" required /></label>
        <button class="btn btn-mini btn-primary" data-action="manual-adjustment" data-id="${esc(o.order_id)}">保存冲减</button>
      </div></div></details>` : ""}`;
  openDrawer(o.name || o.order_id,html);
}
async function reviewOrder(button) {
  const box = button.closest(".review-box"), resolution = box.querySelector(".review-resolution")?.value || null;
  const note = box.querySelector(".review-note")?.value || "";
  if (!note.trim()) throw new Error("请填写复核备注，记录判断依据");
  if (button.dataset.reviewAction === "resolve" && box.querySelector(".review-resolution") && !resolution) throw new Error("请先选择复核结果或填写最终回款日期");
  await api(`/api/finance/orders/${button.dataset.id}/review`,{method:"POST",body:{code:button.dataset.code,action:button.dataset.reviewAction,resolution,note}});
  toast("复核结果已保存并重新计算");
  await openOrder(button.dataset.id);
  if (state.tab === "orders") await loadOrders();
  if (state.tab === "exceptions") await loadExceptions();
  if (state.tab === "dashboard") await loadDashboard();
}
async function manualAdjustment(id) {
  const amount = Number($("#manualAdjustmentAmount").value), event_month = $("#manualAdjustmentMonth").value,
    staff_id = $("#manualAdjustmentStaff").value, reason = $("#manualAdjustmentReason").value.trim();
  if (!amount || amount <= 0 || !event_month || !reason) throw new Error("调整金额、影响月份和原因必填");
  await api("/api/finance/refunds/manual",{method:"POST",body:{order_id:id,amount,event_month,staff_id:staff_id||null,reason}});
  toast("人工调整已登记，将在对应开放期间冲减");
  await openOrder(id);
}

async function openAdjustments() {
  const d = await api("/api/finance/refunds");
  const rows=d.items.map(a=>`<tr>
    <td>${a.order_id?`<button class="btn btn-mini" data-action="open-order" data-id="${esc(a.order_id)}">${esc(a.order_name||a.order_id)}</button>`:"—"}</td>
    <td>${esc(a.staff_name||"—")}</td><td>${esc(a.event_month)}</td>
    <td class="num">${money(a.amount,a.currency)}</td><td class="num strong">${money(a.remaining_amount,a.currency)}</td>
  </tr>`).join("");
  openDrawer("退款冲减",`<div class="table-wrap"><table>
    <thead><tr><th>原订单</th><th>销售</th><th>影响月</th><th class="num">冲减金额</th><th class="num">剩余待冲</th></tr></thead>
    <tbody>${rows||emptyRow(5)}</tbody></table></div>`);
}
function groupTags(issues) {
  return [...new Set((issues||[]).map(x=>x.group))].map(group=>
    `<span class="tag warn">${esc(EXCEPTION_GROUPS[group]||group)}</span>`).join(" ");
}

async function loadExceptions() {
  const period=state.period, type=$("#exceptionType").value, q=$("#exceptionSearch").value.trim();
  const page=state.exceptionPage;
  const d=await api(`/api/finance/exceptions?${qs({page,size:state.exceptionSize,period,q,type})}`);
  if (state.period!==period||state.exceptionPage!==page||$("#exceptionType").value!==type||$("#exceptionSearch").value.trim()!==q) return;
  state.exceptionTotal=d.total;
  state.exceptionSize=d.size;
  $("#exceptionsCount").textContent=`共 ${d.total} 笔`;
  const unassigned = d.unassigned.error || (d.unassigned.phase !== "ready" ? "正在核对未归期回款" : "");
  setStatus("#exceptionFreshness", [freshness(d.preview), unassigned].filter(Boolean).join(" · "));
  $("#exceptionsPage").textContent=`第 ${d.page} 页`;
  const rows=d.items.map(x=>`<tr><td><button class="btn btn-mini" data-action="open-order" data-id="${esc(x.order_id)}">${esc(x.order_name||x.order_id)}</button></td><td>${groupTags(x.issues)}<details class="issue-details"><summary>${x.issues.length} 项原因</summary><ul>${x.issues.map(e=>`<li>${esc(e.message)}</li>`).join("")}</ul></details></td><td>${kindTag(x.order_kind)}</td><td>${esc(x.paid_month||"未归期")}</td></tr>`).join("");
  $("#exceptionsTable").innerHTML=`<thead><tr><th>订单</th><th>分类与原因</th><th>订单类型</th><th>回款月</th></tr></thead><tbody>${rows||emptyRow(4,d.preview.refreshed_at?"暂无匹配异常":"正在核对异常…")}</tbody>`;
}
async function loadStaffRules() {
  const d = await api("/api/finance/rules/staff");
  const rows=d.items.map(r=>`<tr>
    <td class="strong">${esc(r.staff_name)} ${r.staff_id?.startsWith("manual:") ? '<span class="tag warn">待绑定</span>' : ""}</td>
    <td class="num">${(r.starter_rate*100).toFixed(2)}%</td><td class="num">${(r.reorder_rate*100).toFixed(2)}%</td>
    <td class="num">${money(r.signing_fee,r.signing_fee_currency)}</td><td>${esc(r.settlement_currency)}</td>
    <td>${esc(r.effective_from)}<div class="tiny">${esc(r.effective_to||"长期有效")}</div></td>
    <td><button class="btn btn-mini" data-action="edit-staff-rule" data-id="${esc(r.rule_id)}">编辑</button></td>
  </tr>`).join("");
  $("#staffRulesTable").innerHTML = `<thead><tr><th>销售</th><th class="num">首包比例</th><th class="num">Reorder 比例</th><th class="num">签约费</th><th>结算币种</th><th>生效 / 失效</th><th>操作</th></tr></thead><tbody>${rows||emptyRow(7)}</tbody>`;
  state.staffRules = d.items;
}
function openStaffRule(rule) {
  const r = rule || {staff_id:"",staff_name:"",starter_rate:"",reorder_rate:"",signing_fee:0,signing_fee_currency:"EUR",settlement_currency:"EUR",effective_from:"",effective_to:"",note:""};
  const html = `<form id="staffRuleForm" data-original="${esc(rule?.staff_id||"")}" class="form-grid">
    <label>CRM 销售<input name="staff_id" class="input" list="crmStaffList" value="${esc(r.staff_id)}" required /><datalist id="crmStaffList">${(state.meta.staff||[]).map(s=>`<option value="${esc(s.staff_id)}">${esc(s.name)}</option>`).join("")}</datalist></label>
    <label>销售姓名<input name="staff_name" class="input" value="${esc(r.staff_name)}" required /></label>
    <label>首包佣金比例（%）<input name="starter_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? r.starter_rate*100 : ""}" required /></label>
    <label>Reorder 比例（%）<input name="reorder_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule ? r.reorder_rate*100 : ""}" required /></label>
    <label>新店签约费<input name="signing_fee" class="input" type="number" min="0" step="0.01" value="${rule ? r.signing_fee : ""}" required /></label>
    <label>签约费币种<select name="signing_fee_currency" class="input"><option ${r.signing_fee_currency==="EUR"?"selected":""}>EUR</option><option ${r.signing_fee_currency==="USD"?"selected":""}>USD</option></select></label>
    <label>销售结算币种<select name="settlement_currency" class="input"><option ${r.settlement_currency==="EUR"?"selected":""}>EUR</option><option ${r.settlement_currency==="USD"?"selected":""}>USD</option></select></label>
    <label>生效日期<input name="effective_from" class="input" type="date" value="${esc(r.effective_from)}" required /></label>
    <label>失效日期<input name="effective_to" class="input" type="date" value="${esc(r.effective_to||"")}" /></label>
    <label class="span-2">备注<textarea name="note" class="input">${esc(r.note||"")}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button><button class="btn" type="button" data-action="close-drawer">取消</button></div></form>`;
  openDrawer(rule?`编辑 ${rule.staff_name}`:"新增人员费率",html);
}
async function saveStaffRule(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.original_staff_id = form.dataset.original || data.staff_id;
  data.starter_rate = Number(data.starter_rate)/100;
  data.reorder_rate = Number(data.reorder_rate)/100;
  data.signing_fee = Number(data.signing_fee);
  await api("/api/finance/rules/staff",{method:"POST",body:data});
  toast("人员费率已保存");
  closeDrawer();
  await loadStaffRules();
}
async function loadFx() {
  $("#fxForm").elements.period.value = state.period;
  const d = await api("/api/finance/fx");
  $("#fxTable").innerHTML = `<thead><tr><th>结算月</th><th>币种</th><th class="num">100 外币折 CNY</th><th>汇率日期</th><th>来源</th></tr></thead><tbody>${d.items.map(x=>`<tr><td>${esc(x.period)}</td><td>${esc(x.currency)}</td><td class="num">${fmt(x.quote_cny,4)}</td><td>${esc(x.rate_date)}</td><td>${esc(x.source_name)}</td></tr>`).join("")||emptyRow(5)}</tbody>`;
}
async function saveFx(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.quote_cny = Number(data.quote_cny);
  await api("/api/finance/fx",{method:"POST",body:data});
  toast("汇率已保存");
  await loadFx();
}
function showRuleTab(tab) {
  $$("[data-rule-tab]").forEach(b=>b.classList.toggle("active",b.dataset.ruleTab===tab));
  const map = {staff:"#ruleStaff",fx:"#ruleFx"};
  Object.entries(map).forEach(([k,id])=>$(id).classList.toggle("hidden",k!==tab));
  guard(tab==="fx" ? loadFx : loadStaffRules);
}

document.addEventListener("click", event => {
  const ruleTab = event.target.closest("[data-rule-tab]");
  if (ruleTab) { showRuleTab(ruleTab.dataset.ruleTab); return; }
  const el = event.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  if (action === "close-drawer") return closeDrawer();
  guard(async()=>{
    if (action === "open-preview-orders") return openLiveOrders(el);
    if (action === "confirm-preview") return confirmLive(el);
    if (action === "open-adjustments") return openAdjustments();
    if (action === "export-period") { window.location.href = `/api/finance/settlements/export?${qs({period:state.period})}`; return; }
    if (action === "open-batch") return openBatch(el.dataset.id);
    if (action === "batch-action") return batchAction(el.dataset.id,el.dataset.batchAction);
    if (action === "load-orders") { state.orderPage=1; return loadOrders(); }
    if (action === "orders-prev") { if(state.orderPage>1)state.orderPage--; return loadOrders(); }
    if (action === "orders-next") { if(state.orderPage*state.orderSize<(state.orderTotal||0))state.orderPage++; return loadOrders(); }
    if (action === "open-order") return openOrder(el.dataset.id);
    if (action === "review-order") return reviewOrder(el);
    if (action === "manual-adjustment") return manualAdjustment(el.dataset.id);
    if (action === "load-exceptions") { state.exceptionPage=1; return loadExceptions(); }
    if (action === "exceptions-prev") { if(state.exceptionPage>1)state.exceptionPage--; return loadExceptions(); }
    if (action === "exceptions-next") { if(state.exceptionPage*state.exceptionSize<(state.exceptionTotal||0))state.exceptionPage++; return loadExceptions(); }
    if (action === "new-staff-rule") return openStaffRule();
    if (action === "edit-staff-rule") return openStaffRule(state.staffRules.find(r=>String(r.rule_id)===el.dataset.id));
  });
});
document.addEventListener("submit", event => {
  if (!["staffRuleForm","fxForm"].includes(event.target.id)) return;
  event.preventDefault();
  guard(async()=> event.target.id === "staffRuleForm" ? saveStaffRule(event.target) : saveFx(event.target));
});
$$(".nav-item").forEach(btn=>btn.addEventListener("click",()=>guard(()=>activate(btn.dataset.tab))));
$("#globalPeriod").addEventListener("change",()=>guard(async()=>{
  const input=$("#globalPeriod");
  if (!input.value) {input.value=state.period;return;}
  state.period=input.value;
  state.orderPage=1;
  state.exceptionPage=1;
  await loadCurrent();
  requestPreview();
}));
$("#btnRefresh").addEventListener("click",()=>guard(async()=>{
  const button=$("#btnRefresh");
  button.disabled=true;
  try { await loadCurrent(); requestPreview(); }
  finally { button.disabled=false; }
}));
$("#orderSearch").addEventListener("keydown",e=>{if(e.key==="Enter"){state.orderPage=1;guard(loadOrders);}});
$("#exceptionSearch").addEventListener("keydown",e=>{if(e.key==="Enter"){state.exceptionPage=1;guard(loadExceptions);}});

(async function init(){
  state.period = new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  $("#globalPeriod").value = state.period;
  void guard(loadMeta);
  ["#settlementStatus", "#settlementStaff"].forEach(id => {
    $(id).addEventListener("change",()=>guard(loadSettlements));
  });
  $("#trendCurrency").addEventListener("change",event=>{state.trendCurrency=event.target.value;renderTrend();});
  $("#exceptionType").addEventListener("change",()=>guard(async()=>{state.exceptionPage=1;await loadExceptions();requestPreview();}));
  document.addEventListener("visibilitychange",()=>{if (!document.hidden) requestPreview();});
  setInterval(requestPreview,60000);
  const tab=location.hash.slice(1);
  await guard(()=>activate(tab==="payments"?"settlements":Object.hasOwn(TITLES,tab)?tab:"dashboard"));
})();

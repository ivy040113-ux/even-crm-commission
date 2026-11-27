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
const LINE_KIND = {original:"原始佣金", manual:"人工调整"};
const EXCEPTIONS = {
  kit_review:"首包配置异常", payment_conflict:"付款状态冲突", missing_paid_at:"缺少最终回款日期",
  refund_unallocated:"退款未分摊到 SKU", discount_missing:"折扣金额未同步", missing_currency:"缺订单币种", missing_line_amount:"缺计佣商品单价或数量", missing_staff:"缺销售顾问",
  missing_rate:"销售未绑定费率", missing_customer:"订单缺客户", unknown_sku:"SKU 未归类",
  no_commissionable:"无计佣主品", test_order:"测试单", after_sales_order:"售后单不计正佣金",
  cancelled_order:"已取消订单", zero_commission:"零佣金", negative_balance:"负余额结转"
};
const EXCEPTION_GROUPS = {order:"订单与商品",rules:"人员与结算规则",payments:"回款待核对",refunds:"退款与调整"};
const TITLES = {
  dashboard:["财务工作台","从应计到付款，一期一结、逐单可追溯"],
  settlements:["月度结算","直接预览当月金额，核对后确认批次"],
  orders:["订单佣金","应计、回款资格、退款与批次一屏核对"],
  payments:["回款与售后","付款发票、售后单和退款冲减台账"],
  exceptions:["异常中心","先解决阻断项，再进入支付"],
  rules:["规则与基础数据","人员费率、汇率、SKU 边界和审计留痕"]
};
const state = {tab:"dashboard", period:null, meta:{staff:[],periods:[]},
  orderPage:1, orderSize:50, exceptionPage:1, exceptionSize:30, trendCurrency:"USD", skus:[], invoicePage:1, afterSalesPage:1};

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
function openDrawer(title, eyebrow, html) {
  $("#drawerTitle").textContent = title;
  $("#drawerEyebrow").textContent = eyebrow;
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

async function loadHealth() {
  const h = await api("/api/health");
  const el = $("#envBadge");
  el.className = `env-badge ${h.has_credentials ? "ok" : "warn"}`;
  el.textContent = h.has_credentials ? "飞书 CRM · 后端直连" : "未配置 CRM 凭证";
}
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
  $$(".nav-item").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tab-panel").forEach(p => p.classList.toggle("active", p.dataset.panel === tab));
  $("#pageTitle").textContent = TITLES[tab][0];
  $("#pageSubtitle").textContent = TITLES[tab][1];
  history.replaceState(null, "", `#${tab}`);
  await guard(loadCurrent);
  requestPreview();
}
async function loadCurrent() {
  if (state.tab === "dashboard") return loadDashboard();
  if (state.tab === "settlements") return loadSettlements();
  if (state.tab === "orders") return loadOrders();
  if (state.tab === "payments") {
    const current = $("[data-payment-tab].active")?.dataset.paymentTab;
    if (current === "aftersales") return loadAfterSales();
    if (current === "adjustments") return loadAdjustments();
    return loadInvoices();
  }
  if (state.tab === "exceptions") return loadExceptions();
  if (state.tab === "rules") {
    const current = $("[data-rule-tab].active")?.dataset.ruleTab;
    if (current === "fx") return loadFx();
    if (current === "skus") return loadSkus();
    if (current === "audit") return loadAudit();
    return loadStaffRules();
  }
}

function freshness(meta, sourceError = null, checkedAt = null) {
  if (!meta) return "等待首次核对";
  const time = meta.refreshed_at ? ` · 结果更新 ${dateTime(meta.refreshed_at)}` : "";
  const checked = checkedAt ? ` · 最近检查 CRM ${dateTime(checkedAt)}` : "";
  if (meta.error || sourceError) return (meta.refreshed_at ? "保留上次结果 · " : "") + (meta.error || sourceError) + time + checked;
  if (meta.phase === "ready") return "数据已核对" + time + checked;
  if (meta.phase === "scan" && meta.scanned) return `正在读取 CRM · 已读取 ${fmt(meta.scanned,0)} 笔${meta.expected == null ? "" : " / " + fmt(meta.expected,0)}` + time;
  if (meta.phase === "work") {
    return meta.stale ? `正在核对变更 · 待处理 ${fmt(meta.remaining,0)} 笔` + time
      : `首次计算 · 已读取 ${fmt(meta.scanned,0)} 笔 · 待处理 ${fmt(meta.remaining,0)} 笔`;
  }
  return meta.refreshed_at ? "正在核对 CRM" + time : "等待首次核对";
}

function renderBatchRows(batches, dashboard = false, status = "本期暂无结算记录") {
  if (!batches?.length) return emptyRow(dashboard ? 8 : 9, status);
  return batches.map(b => {
    const note = b.differences
      ? `<div class="tiny">当前预览 ${money(b.preview_amount,b.currency)}</div>`
      : b.mixed ? '<div class="tiny">本月有多个结算币种，需复核规则</div>'
      : b.missing_fx?.length ? `<div class="tiny">缺汇率 ${esc(b.missing_fx.join("、"))}</div>` : "";
    return `<tr>
      <td><span class="strong">${esc(b.staff_name)}</span><div class="tiny">${esc(b.staff_id)}</div></td>
      ${dashboard ? "" : `<td>${esc(b.period)}</td>`}
      <td>${esc(b.currency)}</td><td class="num">${fmt(b.order_count,0)}</td>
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
  const newer = data.filter(x=>x.refreshed_at).map(x=>x.refreshed_at);
  $("#trendStatus").textContent = `${currency} 商品佣金，签约费单独计算 · ${known}/12 个月已显示${newer.length ? " · 最近更新 " + dateTime(Math.max(...newer)) : ""}`;
  if (!data.length) {
    $("#trendChart").innerHTML = '<div class="chart-empty">正在准备历史走势</div>';
    return;
  }
  const W=780,H=223,top=23,base=178,left=66,right=20;
  const max=Math.max(...data.map(x=>x.value||0),1);
  const slot=(W-left-right)/data.length;
  const grid=[0,.5,1].map(p=>{
    const y=base-(base-top)*p;
    return `<line x1="${left}" y1="${y}" x2="${W-right}" y2="${y}" stroke="#e5ecec"/><text x="${left-8}" y="${y+3}" text-anchor="end" fill="#506568" font-size="11">${fmt(max*p,0)}</text>`;
  }).join("");
  const bars=data.map((d,i)=>{
    const h=(base-top)*(d.value||0)/max, x=left+i*slot+slot/2;
    const status=d.error?"更新失败":d.source==="batch"?"批次快照":d.stale?"更新中":d.source==="crm"?"已核对":"待计算";
    const label=d.value===null?(d.error?"失败":"待算"):fmt(d.value);
    const title=`${d.period} · ${d.value===null?"":money(d.value,currency)+" · "}${status}`;
    return `<g><title>${esc(title)}</title><rect x="${x-slot*.27}" y="${base-(d.value===null?2:Math.max(h,2))}" width="${slot*.54}" height="${d.value===null?2:Math.max(h,2)}" rx="4" fill="${d.value===null?"#d7e3e2":d.source==="batch"?"#76949b":"#1b857b"}"/>
      <text x="${x}" y="${base-h-7}" text-anchor="middle" fill="#345956" font-size="10">${esc(label)}</text>
      <text x="${x}" y="${base+21}" text-anchor="middle" fill="#506568" font-size="10">${esc(d.period.slice(2))}</text></g>`;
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
    ["本月回款候选",fmt(d.paid_orders,0),"按订单回款日筛选",""],
    ["合格订单",fmt(d.eligible.orders,0),"按订单去重",""],
    ["商品佣金",d.eligible.orders==null?"—":grouped(d.eligible.items),d.eligible.orders==null?"等待首次核对":"按订单原币列示","accent"],
    ["待处理异常",fmt(d.open_exceptions,0),"按订单统计",d.open_exceptions?"warn":""],
    ["待冲减退款",pending,`${fmt(d.pending_refund.count,0)} 笔 · 分币种`,d.pending_refund.count?"warn":""],
  ];
  $("#dashboardTiles").innerHTML=tiles.map(([l,v,f,c])=>`<div class="tile ${c}"><div class="label">${esc(l)}</div><div class="value ${String(v).length>16?"small":""}">${esc(v)}</div><div class="foot">${esc(f)}</div></div>`).join("");
  state.trend=d.trend;
  renderTrend();
  const steps=[["preview","实时预览","打开后自动检查 CRM"],["confirmed","财务确认","确认时保存批次快照"],["locked","锁定结算","保持已审核金额"],["paid","登记支付","记录支付时间与编号"]];
  $("#workflowSteps").innerHTML=steps.map(([key,title,text],i)=>`<div class="workflow-step"><span class="step-no">${i+1}</span><div><strong>${title}</strong><small>${text}</small></div><span class="step-count">${key==="preview"?esc(freshness(d.preview,d.source_error)):d.batches.filter(b=>b.status===key).length}</span></div>`).join("");
  $("#dashboardBatches").innerHTML=`<thead><tr><th>销售</th><th>币种</th><th class="num">订单</th><th class="num">原始应付</th><th class="num">调整</th><th class="num">本期应付</th><th>状态</th><th>操作</th></tr></thead><tbody>${renderBatchRows(d.batches,true)}</tbody>`;
  $("#dashboardExceptions").innerHTML=d.exceptions.length?d.exceptions.map(x=>`<div class="exception-item"><div><button class="btn btn-mini" data-action="open-order" data-id="${esc(x.order_id)}">${esc(x.order_name||x.order_id)}</button></div><div>${esc(x.paid_month||"未归期")}</div><div>${groupTags(x.issues)}</div><button class="btn btn-mini" data-action="open-order" data-id="${esc(x.order_id)}">去复核</button></div>`).join(""):`<div class="empty">${d.preview.refreshed_at?"本期暂无已识别异常":"正在核对此月异常"}</div>`;
}

async function loadSettlements() {
  const period=state.period;
  const status=$("#settlementStatus").value, staff_id=$("#settlementStaff").value;
  $("#settlementPeriodTitle").textContent=`${period} 结算`;
  const d=await api(`/api/finance/settlements?${qs({period,status,staff_id})}`);
  if (state.period!==period || $("#settlementStatus").value!==status || $("#settlementStaff").value!==staff_id) return;
  $("#settlementCount").textContent=`共 ${d.total} 条`;
  $("#settlementFreshness").textContent=freshness(d.preview,d.source_error,d.checked_at);
  $("#settlementsTable").innerHTML=`<thead><tr><th>销售</th><th>期间</th><th>币种</th><th class="num">订单</th><th class="num">原始应付</th><th class="num">调整</th><th class="num">本期应付</th><th>状态</th><th>操作</th></tr></thead><tbody>${renderBatchRows(d.items,false,d.preview.refreshed_at?"暂无匹配预览或批次":"正在准备本期实时预览")}</tbody>`;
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
    toast("已确认并保存批次快照");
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
  openDrawer(`${d.summary.staff_name} · ${period}`,"LIVE SETTLEMENT",`<p class="card-sub">${esc(freshness(d.preview))}</p><div class="table-wrap"><table><thead><tr><th>订单</th><th>回款日期</th><th class="num">商品佣金</th><th class="num">结算金额</th></tr></thead><tbody>${rows||emptyRow(4)}</tbody></table></div>${pager}`);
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
  openDrawer(`${b.staff_name} · ${b.period}`,"SETTLEMENT BATCH",html);
}

async function loadOrders() {
  const d = await api(`/api/finance/orders?${qs({page:state.orderPage,size:state.orderSize,period:state.period,q:$("#orderSearch").value.trim(),order_kind:$("#orderKind").value,staff_id:$("#orderStaff").value,paid_month:$("#orderPaidMonth").value,eligible:$("#orderEligible").value,exception:$("#orderException").checked?1:""})}`);
  state.orderTotal = d.total;
  state.orderSize = d.size;
  $("#ordersCount").textContent = `CRM 共 ${d.total} 笔订单 · 当前页 ${d.items.length} 条匹配记录`;
  $("#ordersPage").textContent = `第 ${d.page} 页 · 每页 ${d.size} 条`;
  $("#ordersTable").innerHTML = `<thead><tr><th>订单</th><th>客户</th><th>类型/配置</th><th>销售</th><th class="num">折后计佣净额</th><th class="num">应计佣金</th><th>全额回款月</th><th>资格/异常</th><th></th></tr></thead><tbody>${d.items.map(o=>`<tr class="order-row" data-action="open-order" data-id="${esc(o.order_id)}"><td><div class="order-no">${esc(o.order_name)}${o.order_type==="after_sales_order"?'<span class="tag after-sales">售后</span>':""}</div><div class="tiny">${esc(o.order_id)}</div></td><td>${esc(o.customer_name||"—")}<div class="tiny">${esc(o.email||"")}</div></td><td>${kindTag(o.order_kind,o.order_type)}<div class="tiny">${esc(o.kit_type||"")}</div></td><td>${esc(o.staff_name)}</td><td class="num">${money(o.net_base_usd,o.currency)}</td><td class="num strong">${money(o.commission_usd,o.currency)}${o.signing_fee?`<div class="tiny">签约费 ${money(o.signing_fee,o.signing_fee_currency)}</div>`:""}</td><td>${esc(o.paid_month||"未全额回款")}</td><td>${o.eligible?'<span class="tag ok">可结算</span>':'<span class="tag">暂不可</span>'}<div class="tiny">${exceptionTags(o.exceptions)}</div></td><td><button class="btn btn-mini">详情</button></td></tr>`).join("")||emptyRow(9)}</tbody>`;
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
  const d = await api(`/api/finance/orders/${id}`), o = d.order;
  const commissionable = new Set();
  const staffNames = Object.fromEntries((state.meta.staff || []).map(s => [s.staff_id,s.name]));
  const grossAmounts = d.lines.map(l=>l.gross_order_currency).filter(v=>v!=null);
  const lineGross = grossAmounts.length ? grossAmounts.reduce((sum,v)=>sum+v,0) : null;
  const exclusionReason = o.order_type === "after_sales_order" ? "CRM 订单类型为售后单：保留台账与商品明细，但不产生正佣金。"
    : o.order_type === "test_order" ? "CRM 订单类型为测试单：保留台账，但不计提、不结算。"
    : o.financial_status === "VOIDED" ? "CRM 订单状态为 VOIDED：不计提，也不参与客户首单判断。" : "";
  d.commissions.forEach(c => (parseJSON(c.detail,{}).line_details||[]).forEach(x=>commissionable.add(x.line_id)));
  const html = `<div class="drawer-section"><div class="info-grid">
    ${[["客户",esc(o.customer_name||o.customer_id)],["订单类型",esc(KIND[d.commissions[0]?.order_kind]||o.order_type)],["下单日期",dateText(o.created_at)],["订单头总额",`${money(o.total_fcy,o.currency)} / USD ${fmt(o.total_usd)}`],["商品行合计",`${money(lineGross,o.currency)}${!o.total_fcy&&lineGross?" · 订单头为0，按行计佣":""}`],["付款状态",esc(o.financial_status||"—")],["最终回款",dateTime(o.paid_at)],["VAT",money(o.taxes_fcy,o.currency)],["运费",money(o.shipping_fcy,o.currency)],["订单头折扣",money(o.discount_fcy,o.currency)]].map(([l,v])=>`<div class="info-item"><label>${l}</label><div>${v}</div></div>`).join("")}</div>${exclusionReason?`<div class="notice warn" style="margin-top:12px">${exclusionReason}</div>`:""}</div>
    <div class="drawer-section"><h3>佣金计算与资格</h3>${d.commissions.map(c=>{
      const detail=parseJSON(c.detail,{}), pre=c.pre_refund_commission_usd||0;
      return `<div class="formula"><strong>${esc(c.staff_name)} · ${esc(KIND[c.order_kind]||c.order_kind)} ${esc(c.kit_type||"")}</strong><br>
        <code>折后计佣净额 ${money(c.net_base_usd,c.currency)} × ${(Number(c.rate||0)*100).toFixed(2)}% = ${money(pre,c.currency)}</code><br>
        锁定前已扣退款 ${money(c.refund_before_usd,c.currency)} · 当前应计 ${money(c.commission_usd,c.currency)}${c.signing_fee?` · 签约费 ${money(c.signing_fee,c.signing_fee_currency)}`:""}<br>
        ${c.eligible?`<span class="tag ok">可进入 ${esc(c.paid_month)} 实际结算</span>`:`<span class="tag warn">暂不可自动结算</span>`} ${exceptionTags(c.exceptions)}
        <div class="tiny">签约费币种：${esc(c.signing_fee_currency||"—")} · 付款依据：${esc(detail.payment_source||c.payment_source||"—")}</div></div>
        ${reviewBoxes(o.order_id,c.exceptions)}`;}).join("")||'<div class="empty">尚未重算应计佣金</div>'}</div>
    <div class="drawer-section"><h3>订单行与折扣</h3><div class="table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">数量</th><th class="num">金额 ${esc(o.currency||"")}</th><th class="num">折扣 ${esc(o.currency||"")}</th><th class="num">折后 ${esc(o.currency||"")}</th><th>计佣</th><th>销售</th></tr></thead><tbody>${d.lines.map(l=>`<tr><td>${esc(l.sku||"—")}<div class="tiny">${esc(l.title||"")}</div></td><td class="num">${fmt(l.qty,0)}</td><td class="num">${fmt(l.gross_order_currency)}</td><td class="num">${fmt(l.discount_order_currency)}</td><td class="num">${fmt(l.net_order_currency)}</td><td>${commissionable.has(l.line_id)?'<span class="tag ok">计佣</span>':'<span class="tag">不计</span>'}</td><td>${esc(staffNames[l.consultant_id]||l.consultant_id||"—")}</td></tr>`).join("")||emptyRow(7)}</tbody></table></div></div>
    <div class="drawer-section"><h3>付款发票</h3><div class="table-wrap"><table><thead><tr><th>类型</th><th>发票号</th><th>状态</th><th>创建时间</th></tr></thead><tbody>${[...d.payment_invoices.map(x=>({...x,_type:"PI"})),...d.commercial_invoices.map(x=>({...x,_type:"CI"}))].map(x=>`<tr><td>${x._type}</td><td>${esc(x.pi_no||x.ci_no||x.invoice_id||"—")}</td><td>${esc(x.status||"—")}</td><td>${dateTime(x.created_at)}</td></tr>`).join("")||emptyRow(4,"没有同步到付款发票")}</tbody></table></div></div>
    <div class="drawer-section"><h3>售后与退款</h3><div class="table-wrap"><table><thead><tr><th>售后单</th><th>原因</th><th>创建时间</th></tr></thead><tbody>${d.after_sales.map(a=>`<tr><td>${esc(a.as_no||a.after_sales_id)}</td><td>${esc(a.reason||a.description||"—")}</td><td>${dateTime(a.created_at)}</td></tr>`).join("")||emptyRow(3,"无售后记录")}</tbody></table></div><div class="table-wrap"><table><thead><tr><th>Credit Note</th><th>SKU</th><th class="num">数量</th><th class="num">退款金额</th><th>时间</th></tr></thead><tbody>${d.refunds.map(r=>`<tr><td>${esc(r.cn_no)}<div class="tiny">${esc(r.cn_status)}</div></td><td>${esc(r.sku||r.description||"—")}</td><td class="num">${fmt(r.qty)}</td><td class="num">${r.refund_amount==null?"未提供":money(r.refund_amount,o.currency)}</td><td>${dateText(r.created_at)}</td></tr>`).join("")||emptyRow(5,"无退款明细")}</tbody></table></div></div>
    ${d.reviews.length?`<div class="drawer-section"><h3>复核留痕</h3><div class="table-wrap"><table><thead><tr><th>异常</th><th>结论</th><th>备注</th><th>操作人 / 时间</th></tr></thead><tbody>${d.reviews.map(r=>`<tr><td>${esc(EXCEPTIONS[r.review_type]||r.review_type)}</td><td>${r.decision==="approved"?"已批准":"不通过"}</td><td class="wrap">${esc(r.note||"—")}</td><td>${esc(r.reviewed_by)}<div class="tiny">${dateTime(r.reviewed_at)}</div></td></tr>`).join("")}</tbody></table></div></div>`:""}
    <div class="drawer-section"><h3>所在结算批次</h3><div class="table-wrap"><table><thead><tr><th>期间</th><th>销售</th><th>类型</th><th class="num">金额</th><th>状态</th><th></th></tr></thead><tbody>${d.batches.map(b=>`<tr><td>${esc(b.period)}</td><td>${esc(b.staff_name)}</td><td>${esc(b.line_kind)}</td><td class="num">${money(b.amount,b.currency)}</td><td><span class="pill ${b.status}">${STATUS[b.status]}</span></td><td><button class="btn btn-mini" data-action="open-batch" data-id="${b.batch_id}">查看批次</button></td></tr>`).join("")||emptyRow(6,"尚未进入结算批次")}</tbody></table></div></div>
    <div class="drawer-section"><h3>登记退款 / 人工调整</h3><div class="review-box"><div class="review-actions"><label>调整金额（正数表示冲减）<input id="manualAdjustmentAmount" class="input" type="number" min="0.01" step="0.01" /></label><label>影响月份<input id="manualAdjustmentMonth" class="input" type="month" value="${esc(state.period)}" /></label><label>销售<select id="manualAdjustmentStaff" class="input"><option value="">按订单自动判断</option>${d.commissions.map(c=>`<option value="${esc(c.staff_id)}">${esc(c.staff_name)}</option>`).join("")}</select></label><label>原因<input id="manualAdjustmentReason" class="input" placeholder="必填，记录调整依据" /></label><button class="btn btn-mini btn-primary" data-action="manual-adjustment" data-id="${esc(o.order_id)}">保存调整</button></div></div></div>`;
  openDrawer(o.name || o.order_id,"ORDER COMMISSION",html);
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

async function loadInvoices() {
  const d = await api(`/api/finance/payments?page=${state.invoicePage}`);
  state.invoiceTotal = d.total;
  $("#invoicePage").textContent = `第 ${d.page} 页`;
  const labels = {paid:"已付款",partial:"部分付款",cancelled:"已取消",pending:"待核实"};
  $("#invoiceCount").textContent = `CRM 共 ${d.total} 条 · 本页 ${d.items.length} 条`;
  $("#invoicesTable").innerHTML = `<thead><tr><th>订单</th><th>发票号</th><th>状态</th><th>创建时间</th><th>发票标识</th></tr></thead><tbody>${d.items.map(i=>{
    const code = i.payment_status || (d.status_options[i.status]||"").toLowerCase() || "pending";
    return `<tr><td>${i.order_id?`<button class="btn btn-mini" data-action="open-order" data-id="${esc(i.order_id)}">${esc(i.order_name||i.order_id)}</button>`:"—"}</td><td>${esc(i.pi_no||i.invoice_id||"—")}</td><td><span class="tag ${code==="paid"?"ok":"warn"}">${esc(labels[code]||code)}</span><div class="tiny">${esc(i.status||"")}</div></td><td>${dateTime(i.created_at)}</td><td>${esc(i.invoice_id)}</td></tr>`;
  }).join("")||emptyRow(5)}</tbody>`;
}
async function loadAfterSales() {
  const d = await api(`/api/finance/after-sales?page=${state.afterSalesPage}`);
  state.afterSalesTotal = d.total;
  $("#afterSalesPage").textContent = `第 ${d.page} 页`;
  $("#afterSalesTable").innerHTML = `<thead><tr><th>售后单</th><th>关联订单</th><th>原因 / 描述</th><th>创建时间</th></tr></thead><tbody>${d.items.map(a=>`<tr><td><span class="tag after-sales">售后单</span> ${esc(a.as_no||a.after_sales_id)}</td><td>${a.order_id?`<button class="btn btn-mini" data-action="open-order" data-id="${esc(a.order_id)}">${esc(a.order_name||a.order_id)}</button>`:"—"}</td><td class="wrap">${esc(a.reason||a.description||"—")}</td><td>${dateTime(a.created_at)}</td></tr>`).join("")||emptyRow(4)}</tbody>`;
  $("#creditNotesTable").innerHTML = `<thead><tr><th>Credit Note</th><th class="num">金额</th><th>状态</th><th>创建时间</th><th>更新时间</th></tr></thead><tbody>${d.credit_notes.map(n=>`<tr><td>${esc(n.cn_no||n.credit_note_id)}</td><td class="num">${fmt(n.amount)}</td><td>${esc(n.status||"—")}</td><td>${dateTime(n.created_at)}</td><td>${dateTime(n.updated_at)}</td></tr>`).join("")||emptyRow(5)}</tbody>`;
}
async function loadAdjustments() {
  const d = await api("/api/finance/refunds");
  $("#adjustmentsTable").innerHTML = `<thead><tr><th>调整</th><th>原订单</th><th>销售</th><th>影响月</th><th class="num">原币种冲减</th><th class="num">剩余待冲</th><th>状态</th><th>来源</th></tr></thead><tbody>${d.items.map(a=>`<tr><td>#${a.adjustment_id}<div class="tiny">${esc(a.adjustment_type)}</div></td><td>${a.order_id?`<button class="btn btn-mini" data-action="open-order" data-id="${esc(a.order_id)}">${esc(a.order_id)}</button>`:"—"}</td><td>${esc(a.staff_name)}</td><td>${esc(a.event_month)}</td><td class="num">${money(a.amount,a.currency)}</td><td class="num strong">${money(a.remaining_amount,a.currency)}</td><td><span class="tag ${a.status==="closed"?"ok":"warn"}">${esc(a.status)}</span></td><td class="wrap">${esc(a.detail.reason||a.detail.refund_key||a.refund_key)}${a.source_batch_id?`<div class="tiny">原批次 #${a.source_batch_id}</div>`:""}</td></tr>`).join("")||emptyRow(8)}</tbody>`;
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
  $("#exceptionsCount").textContent=`共 ${d.total} 笔待复核订单`;
  $("#exceptionFreshness").textContent=freshness(d.preview)
    +(d.unassigned.phase!=="ready"?" · 未归期回款记录仍在核对":"");
  $("#exceptionsPage").textContent=`第 ${d.page} 页`;
  const rows=d.items.map(x=>`<tr><td>${esc(x.order_name||x.order_id)}<div class="tiny">${esc(x.order_id)}</div></td><td>${groupTags(x.issues)}<details class="issue-details"><summary>查看 ${x.issues.length} 项原因</summary><ul>${x.issues.map(e=>`<li>${esc(e.message)}</li>`).join("")}</ul></details></td><td>${kindTag(x.order_kind)}</td><td>${esc(x.paid_month||"未归期")}</td><td><span class="tag warn">待复核</span></td><td><button class="btn btn-mini btn-primary" data-action="open-order" data-id="${esc(x.order_id)}">打开订单</button></td></tr>`).join("");
  $("#exceptionsTable").innerHTML=`<thead><tr><th>订单</th><th>分类与原因</th><th>订单类型</th><th>回款月</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows||emptyRow(6,d.preview.refreshed_at?"当前筛选下没有异常":"正在核对此月异常")}</tbody>`;
}
async function loadStaffRules() {
  const d = await api("/api/finance/rules/staff");
  $("#staffRulesTable").innerHTML = `<thead><tr><th>销售</th><th>CRM 绑定</th><th class="num">首包比例</th><th class="num">Reorder 比例</th><th class="num">签约费</th><th>结算币种</th><th>生效 / 失效</th><th>备注</th><th></th></tr></thead><tbody>${d.items.map(r=>`<tr><td class="strong">${esc(r.staff_name)}</td><td>${r.crm_staff_name?`<span class="tag ok">${esc(r.crm_staff_name)}</span>`:`<span class="tag warn">待绑定</span><div class="tiny">${esc(r.staff_id)}</div>`}</td><td class="num">${(r.starter_rate*100).toFixed(2)}%</td><td class="num">${(r.reorder_rate*100).toFixed(2)}%</td><td class="num">${money(r.signing_fee,r.signing_fee_currency)}</td><td>${esc(r.settlement_currency)}</td><td>${esc(r.effective_from)}<div class="tiny">${esc(r.effective_to||"持续有效")}</div></td><td class="wrap">${esc(r.note||"—")}</td><td><button class="btn btn-mini" data-action="edit-staff-rule" data-id="${r.rule_id}">编辑</button></td></tr>`).join("")||emptyRow(9)}</tbody>`;
  state.staffRules = d.items;
}
function openStaffRule(rule) {
  const r = rule || {staff_id:"",staff_name:"",starter_rate:.08,reorder_rate:.08,signing_fee:150,signing_fee_currency:"EUR",settlement_currency:"EUR",effective_from:"2020-01-01",effective_to:"",note:""};
  const html = `<form id="staffRuleForm" data-original="${esc(rule?.staff_id||"")}" class="form-grid">
    <label>CRM 销售 ID<input name="staff_id" class="input" list="crmStaffList" value="${esc(r.staff_id)}" required /><datalist id="crmStaffList">${(state.meta.staff||[]).map(s=>`<option value="${esc(s.staff_id)}">${esc(s.name)}</option>`).join("")}</datalist><div class="tiny">可选择 CRM 销售；未匹配人员保留 manual: 标识</div></label>
    <label>销售姓名<input name="staff_name" class="input" value="${esc(r.staff_name)}" required /></label>
    <label>首包佣金比例（%）<input name="starter_rate" class="input" type="number" min="0" max="100" step="0.01" value="${r.starter_rate*100}" required /></label>
    <label>Reorder 比例（%）<input name="reorder_rate" class="input" type="number" min="0" max="100" step="0.01" value="${r.reorder_rate*100}" required /></label>
    <label>新店签约费<input name="signing_fee" class="input" type="number" min="0" step="0.01" value="${r.signing_fee}" required /></label>
    <label>签约费币种<select name="signing_fee_currency" class="input"><option ${r.signing_fee_currency==="EUR"?"selected":""}>EUR</option><option ${r.signing_fee_currency==="USD"?"selected":""}>USD</option></select></label>
    <label>销售结算币种<select name="settlement_currency" class="input"><option ${r.settlement_currency==="EUR"?"selected":""}>EUR</option><option ${r.settlement_currency==="USD"?"selected":""}>USD</option></select></label>
    <label>生效日期<input name="effective_from" class="input" type="date" value="${esc(r.effective_from)}" required /></label>
    <label>失效日期<input name="effective_to" class="input" type="date" value="${esc(r.effective_to||"")}" /></label>
    <label class="span-2">备注<textarea name="note" class="input">${esc(r.note||"")}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存并留痕</button><button class="btn" type="button" data-action="close-drawer">取消</button></div></form>`;
  openDrawer(rule?`编辑 ${rule.staff_name}`:"新增人员费率","STAFF RULE",html);
}
async function saveStaffRule(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.original_staff_id = form.dataset.original || data.staff_id;
  data.starter_rate = Number(data.starter_rate)/100;
  data.reorder_rate = Number(data.reorder_rate)/100;
  data.signing_fee = Number(data.signing_fee);
  await api("/api/finance/rules/staff",{method:"POST",body:data});
  toast("人员费率已保存并记录审计");
  closeDrawer();
  await loadStaffRules();
}
async function loadFx() {
  $("#fxForm").elements.period.value = state.period;
  const d = await api("/api/finance/fx");
  $("#fxTable").innerHTML = `<thead><tr><th>结算月</th><th>币种</th><th class="num">100 外币折 CNY</th><th>汇率日期</th><th>来源</th><th>人工锁定</th></tr></thead><tbody>${d.items.map(x=>`<tr><td>${esc(x.period)}</td><td>${esc(x.currency)}</td><td class="num">${fmt(x.quote_cny,4)}</td><td>${esc(x.rate_date)}</td><td>${esc(x.source_name)}</td><td>${x.locked?"是":"否"}</td></tr>`).join("")||emptyRow(6)}</tbody>`;
}
async function saveFx(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.quote_cny = Number(data.quote_cny);
  await api("/api/finance/fx",{method:"POST",body:data});
  toast("汇率已保存，可生成对应月份结算草稿");
  await loadFx();
}
async function loadSkus() {
  const d = await api("/api/sku-rules");
  state.skus = d.items;
  renderSkus();
}
function renderSkus() {
  const q = $("#skuSearch").value.trim().toLowerCase();
  const items = state.skus.filter(r => !q || `${r.sku_key} ${r.category} ${r.note}`.toLowerCase().includes(q));
  $("#skuGroups").innerHTML = [1,0].map(comm => {
    const group = items.filter(r=>r.commissionable===comm);
    return `<div class="rule-group"><h3 class="rule-group-title">${comm?"计佣商品":"不计佣商品"}<span>${group.length} 条 · ${comm?"首包 RF 仍由首包规则单独判断":"VAT、运费、赠品及物料不进入佣金基数"}</span></h3><div class="table-wrap"><table><thead><tr><th>匹配键</th><th>匹配方式</th><th>类别</th><th>套装角色</th><th>说明</th><th>操作</th></tr></thead><tbody>${group.map(r=>`<tr><td class="strong">${esc(r.sku_key)}</td><td>${r.match_type==="prefix"?"前缀":"精确"}</td><td>${esc(r.category)}</td><td>${esc(r.kit_role||"—")}</td><td class="wrap">${esc(r.note||"")}</td><td><button class="btn btn-mini" data-action="toggle-sku" data-id="${esc(r.sku_key)}">改为${comm?"不计佣":"计佣"}</button></td></tr>`).join("")||emptyRow(6)}</tbody></table></div></div>`;
  }).join("");
}
async function toggleSku(key) {
  const r = state.skus.find(x=>x.sku_key===key);
  if (!r) return;
  await api("/api/finance/rules/skus",{method:"POST",body:{...r,commissionable:r.commissionable?0:1}});
  toast("SKU 规则已更新，刷新订单可查看新口径");
  await loadSkus();
}
async function loadAudit() {
  const d = await api("/api/finance/audit");
  $("#auditTable").innerHTML = `<thead><tr><th>时间</th><th>动作</th><th>对象</th><th>操作人</th><th>详情</th></tr></thead><tbody>${d.items.map(a=>`<tr><td>${dateTime(a.created_at)}</td><td>${esc(a.action)}</td><td>${esc(a.entity_id)}</td><td>${esc(a.actor)}</td><td class="audit-detail">${esc(a.detail)}</td></tr>`).join("")||emptyRow(5)}</tbody>`;
}

function showPaymentTab(tab) {
  $$("[data-payment-tab]").forEach(b=>b.classList.toggle("active",b.dataset.paymentTab===tab));
  const map = {invoices:"#paymentInvoices",aftersales:"#paymentAftersales",adjustments:"#paymentAdjustments"};
  Object.entries(map).forEach(([k,id])=>$(id).classList.toggle("hidden",k!==tab));
  guard(async()=>{ if(tab==="invoices")await loadInvoices(); if(tab==="aftersales")await loadAfterSales(); if(tab==="adjustments")await loadAdjustments(); });
}
function showRuleTab(tab) {
  $$("[data-rule-tab]").forEach(b=>b.classList.toggle("active",b.dataset.ruleTab===tab));
  const map = {staff:"#ruleStaff",fx:"#ruleFx",skus:"#ruleSkus",audit:"#ruleAudit"};
  Object.entries(map).forEach(([k,id])=>$(id).classList.toggle("hidden",k!==tab));
  guard(async()=>{ if(tab==="staff")await loadStaffRules(); if(tab==="fx")await loadFx(); if(tab==="skus")await loadSkus(); if(tab==="audit")await loadAudit(); });
}

document.addEventListener("click", event => {
  const paymentTab = event.target.closest("[data-payment-tab]");
  if (paymentTab) { showPaymentTab(paymentTab.dataset.paymentTab); return; }
  const ruleTab = event.target.closest("[data-rule-tab]");
  if (ruleTab) { showRuleTab(ruleTab.dataset.ruleTab); return; }
  const el = event.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  if (action === "close-drawer") return closeDrawer();
  guard(async()=>{
    if (action === "go-settlements") return activate("settlements");
    if (action === "go-exceptions") return activate("exceptions");
    if (action === "load-settlements") return loadSettlements();
    if (action === "open-preview-orders") return openLiveOrders(el);
    if (action === "confirm-preview") return confirmLive(el);
    if (action === "export-period") { window.location.href = `/api/finance/settlements/export?${qs({period:state.period})}`; return; }
    if (action === "open-batch") return openBatch(el.dataset.id);
    if (action === "batch-action") return batchAction(el.dataset.id,el.dataset.batchAction);
    if (action === "load-orders") { state.orderPage=1; return loadOrders(); }
    if (action === "orders-prev") { if(state.orderPage>1)state.orderPage--; return loadOrders(); }
    if (action === "orders-next") { if(state.orderPage*state.orderSize<(state.orderTotal||0))state.orderPage++; return loadOrders(); }
    if (action === "open-order") return openOrder(el.dataset.id);
    if (action === "review-order") return reviewOrder(el);
    if (action === "manual-adjustment") return manualAdjustment(el.dataset.id);
    if (action === "invoice-prev") { if(state.invoicePage>1)state.invoicePage--; return loadInvoices(); }
    if (action === "invoice-next") { if(state.invoicePage*50<(state.invoiceTotal||0))state.invoicePage++; return loadInvoices(); }
    if (action === "aftersales-prev") { if(state.afterSalesPage>1)state.afterSalesPage--; return loadAfterSales(); }
    if (action === "aftersales-next") { if(state.afterSalesPage*50<(state.afterSalesTotal||0))state.afterSalesPage++; return loadAfterSales(); }
    if (action === "load-exceptions") { state.exceptionPage=1; return loadExceptions(); }
    if (action === "exceptions-prev") { if(state.exceptionPage>1)state.exceptionPage--; return loadExceptions(); }
    if (action === "exceptions-next") { if(state.exceptionPage*state.exceptionSize<(state.exceptionTotal||0))state.exceptionPage++; return loadExceptions(); }
    if (action === "new-staff-rule") return openStaffRule();
    if (action === "edit-staff-rule") return openStaffRule(state.staffRules.find(r=>String(r.rule_id)===el.dataset.id));
    if (action === "toggle-sku") return toggleSku(el.dataset.id);
  });
});
document.addEventListener("submit", event => {
  if (!["staffRuleForm","fxForm"].includes(event.target.id)) return;
  event.preventDefault();
  guard(async()=> event.target.id === "staffRuleForm" ? saveStaffRule(event.target) : saveFx(event.target));
});
$$(".nav-item").forEach(btn=>btn.addEventListener("click",()=>guard(()=>activate(btn.dataset.tab))));
$("#globalPeriod").addEventListener("change",()=>guard(async()=>{state.period=$("#globalPeriod").value;state.orderPage=1;state.exceptionPage=1;await loadCurrent();requestPreview();}));
$("#btnRefresh").addEventListener("click",()=>guard(async()=>{
  const button=$("#btnRefresh");
  button.disabled=true;
  try { await loadCurrent(); requestPreview(); }
  finally { button.disabled=false; }
}));
$("#skuSearch").addEventListener("input",renderSkus);
$("#orderSearch").addEventListener("keydown",e=>{if(e.key==="Enter"){state.orderPage=1;guard(loadOrders);}});
$("#exceptionSearch").addEventListener("keydown",e=>{if(e.key==="Enter"){state.exceptionPage=1;guard(loadExceptions);}});

(async function init(){
  state.period = new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  $("#globalPeriod").value = state.period;
  void Promise.all([guard(loadHealth),guard(loadMeta)]);
  $("#trendCurrency").addEventListener("change",event=>{state.trendCurrency=event.target.value;renderTrend();});
  $("#exceptionType").addEventListener("change",()=>guard(async()=>{state.exceptionPage=1;await loadExceptions();requestPreview();}));
  document.addEventListener("visibilitychange",()=>{if (!document.hidden) requestPreview();});
  setInterval(requestPreview,60000);
  await guard(()=>activate(location.hash.slice(1) in TITLES?location.hash.slice(1):"dashboard"));
})();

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
  kit_review:"首包配置异常", kit_scope_review:"首包套装待确认", payment_conflict:"付款状态冲突", missing_paid_at:"缺少最终回款日期",
  refund_unallocated:"退款未分摊到 SKU", discount_missing:"折扣金额未同步", missing_currency:"缺订单币种", missing_line_amount:"缺计佣商品单价或数量", missing_staff:"缺销售顾问",
  missing_rate:"销售未绑定费率", missing_customer:"订单缺客户", unknown_sku:"SKU 未归类",
  no_commissionable:"无计佣主品", test_order:"测试单", after_sales_order:"售后单不计正佣金",
  cancelled_order:"已取消订单", zero_commission:"零佣金", negative_balance:"负余额结转"
};
const EXCEPTION_GROUPS = {order:"订单与商品",rules:"人员与结算规则",payments:"回款待核对",refunds:"退款与调整"};
const TITLES = {
  dashboard:"总览",
  settlements:"应结销售佣金",
  accruals:"订单应计佣金",
  orders:"订单佣金",
  exceptions:"异常中心",
  rules:"人员管理"
};
const state = {tab:"dashboard", period:null, meta:{staff:[],periods:[]},
  orderPage:1, orderPages:0, orderFilters:{}, accrualPage:1, accrualPages:0, exceptionPage:1, exceptionSize:30, trendCurrency:"USD"};
const staffChannel=typeof BroadcastChannel==="function"?new BroadcastChannel("commission-staff"):null;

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
function monthlyOrderAttrs(row) {
  return `data-action="open-preview-orders" data-period="${esc(row.period)}" data-staff="${esc(row.staff_id)}" data-currency="${esc(row.currency)}"`;
}
function monthlyIssue(row) {
  if (row.mixed) return "需核对结算币种";
  if (row.missing_fx?.length) return "缺汇率 " + row.missing_fx.join("、");
  return "";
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
  const previous=state.meta.revision;
  const current = new Date().toISOString().slice(0,7);
  const m = await api("/api/finance/meta");
  if (previous!==undefined&&m.revision===previous) return false;
  state.meta = m;
  const valid = (m.periods || []).filter(p => p <= current);
  state.period = state.period || m.current || valid[0] || current;
  $("#globalPeriod").value = state.period;
  ["#settlementStaff", "#orderStaff", "#accrualStaff"].forEach(id => {
    const selected=$(id).value;
    $(id).innerHTML = '<option value="">全部销售</option>' + staffOptions(selected);
  });
  if (state.orderFilters.staff_id&&!m.staff.some(s=>s.staff_id===state.orderFilters.staff_id)) {
    delete state.orderFilters.staff_id;
    state.orderPage=1;
  }
  return previous!==undefined&&m.revision!==previous;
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
  $("#periodLabel").textContent = tab==="orders" ? "下单月" : tab==="accruals" ? "CI 应计月" : "应结月";
  $("#periodPicker").classList.toggle("hidden", tab==="rules");
  history.replaceState(null, "", `#${tab}`);
  await guard(loadCurrent);
  requestPreview();
}
async function loadCurrent() {
  if (state.tab === "dashboard") return loadDashboard();
  if (state.tab === "settlements") return loadSettlements();
  if (state.tab === "accruals") return loadAccruals();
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

function renderSettlementRows(items, status) {
  if (!items.length) return emptyRow(6, status);
  return items.map(b => {
    const note = monthlyIssue(b);
    return `<tr>
      <td><span class="strong">${esc(b.staff_name)}</span></td>
      <td class="num">${fmt(b.order_count,0)}</td>
      <td class="num">${money(b.original_amount,b.currency)}</td><td class="num">${money(b.adjustment_amount,b.currency)}</td>
      <td class="num strong">${money(b.payable_amount,b.currency)}${b.pending_offset > 0 ? `<div class="tiny">结转 ${money(b.pending_offset,b.currency)}</div>` : ""}${note?`<div class="tiny">${esc(note)}</div>`:""}</td>
      <td><button class="btn btn-mini" ${monthlyOrderAttrs(b)}>订单明细</button></td></tr>`;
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
    ["结转退款",pending,d.pending_refund.count?"warn":""],
  ];
  $("#dashboardTiles").innerHTML=tiles.map(([l,v,c])=>`<div class="tile ${c}"><div class="label">${esc(l)}</div><div class="value ${String(v).length>16?"small":""}">${esc(v)}</div></div>`).join("");
  state.trend=d.trend;
  renderTrend();
  const rows=d.batches.map(b=>{
    const issue=monthlyIssue(b);
    return `<tr><td><button class="btn btn-mini" ${monthlyOrderAttrs(b)}>${esc(b.staff_name)}</button></td>
      <td class="num">${fmt(b.order_count,0)}</td><td class="num strong">${money(b.payable_amount,b.currency)}${issue?`<div class="tiny">${esc(issue)}</div>`:""}</td></tr>`;
  }).join("");
  $("#dashboardStaff").innerHTML=`<thead><tr><th>销售</th><th class="num">可结算订单数</th><th class="num">应付佣金</th></tr></thead>
    <tbody>${rows||emptyRow(3,d.preview.phase==="ready"?"本月暂无应付佣金":"正在更新…")}</tbody>`;
}

async function loadSettlements() {
  const period=state.period;
  const staff_id=$("#settlementStaff").value;
  $("#exportMonthly").disabled=true;
  const d=await api(`/api/finance/settlements?${qs({period,staff_id})}`);
  if (state.period!==period || $("#settlementStaff").value!==staff_id) return;
  $("#settlementCount").textContent=`共 ${d.total} 条`;
  setStatus("#settlementFreshness", freshness(d.preview,d.source_error));
  $("#exportMonthly").disabled=d.preview.phase!=="ready"||!d.total;
  $("#settlementsTable").innerHTML=`<thead><tr><th>销售</th><th class="num">订单数</th><th class="num">计算佣金</th><th class="num">退款调整</th><th class="num">应付佣金</th><th>明细</th></tr></thead><tbody>${renderSettlementRows(d.items,d.preview.refreshed_at?"暂无匹配记录":"正在计算…")}</tbody>`;
}

async function loadAccruals() {
  const period=state.period, requested=state.accrualPage, staff=$("#accrualStaff").value;
  const headings='<thead><tr><th>CI</th><th>门店</th><th>销售</th><th>发货日期</th><th class="num">计提基数</th><th class="num">商品计提</th><th class="num">签约费</th></tr></thead>';
  $("#accrualsTable").innerHTML=headings+`<tbody>${emptyRow(7,"正在读取 CI…")}</tbody>`;
  const data=await api("/api/finance/accruals?"+qs({period,page:requested,staff_id:staff}));
  if (state.period!==period||state.accrualPage!==requested||$("#accrualStaff").value!==staff) return;
  state.accrualPage=data.page;
  state.accrualPages=data.pages;
  state.accrualRows=data.items;
  $("#accrualCount").textContent=`共 ${data.total} 条`;
  $("#accrualPage").textContent=`第 ${data.pages?data.page:0} / ${data.pages} 页`;
  $('[data-action="accruals-prev"]').disabled=data.page<=1;
  $('[data-action="accruals-next"]').disabled=data.page>=data.pages;
  const rows=data.items.map(row=>`<tr><td><button class="btn btn-mini" data-action="open-accrual" data-id="${esc(row.ci_id+":"+row.staff_id)}">${esc(row.ci_no||row.ci_id)}</button></td>
    <td>${esc(row.store_name||"—")}</td><td>${esc(row.staff_name)}</td><td>${dateText(row.shipped_at)}</td>
    <td class="num">${money(row.base,row.currency)}</td><td class="num strong">${money(row.commission,row.currency)}
      ${row.issues.length?`<div class="tiny">${esc(row.issues[0])}</div>`:""}</td><td class="num">${row.signing_fee?money(row.signing_fee,row.signing_currency):fmt(row.signing_fee)}</td></tr>`).join("");
  $("#accrualsTable").innerHTML=headings+`<tbody>${rows||emptyRow(7,"暂无订单应计")}</tbody>`;
}

function openAccrual(id) {
  const row=state.accrualRows.find(item=>item.ci_id+":"+item.staff_id===id);
  if (!row) return;
  const fields=[["订单",esc(row.order_name||"—")],["类型",kindTag(row.order_kind)],["门店",esc(row.store_name||"—")],
    ["销售",esc(row.staff_name)],["CI 日期",dateText(row.invoice_at)],["费率",row.rate==null?"—":fmt(row.rate*100)+"%"],
    ["商品计提",money(row.commission,row.currency)],["签约费",row.signing_fee?money(row.signing_fee,row.signing_currency):fmt(row.signing_fee)]];
  const info=fields.map(([k,v])=>`<div class="info-item"><label>${k}</label><div>${v}</div></div>`).join("");
  const issues=row.issues.map(issue=>`<span class="tag warn">${esc(issue)}</span>`).join(" ");
  const lines=row.lines.map(line=>`<tr><td>${esc(line.sku||"—")}<div class="tiny">${esc(line.title||"")}</div></td>
    <td class="num">${fmt(line.qty,0)}</td><td class="num">${money(line.amount,row.currency)}</td>
    <td>${dateText(line.shipped_at)}</td><td>${line.included?"是":"否"}</td></tr>`).join("");
  openDrawer(row.ci_no||row.ci_id,`<div class="drawer-section info-grid">${info}</div>
    ${row.commission_id?`<div class="drawer-section"><button class="btn" data-action="open-commission" data-id="${esc(row.commission_id)}">查看统一台账</button></div>`:""}
    ${issues?`<div class="drawer-section">${issues}</div>`:""}
    <div class="drawer-section table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">发货数量</th>
      <th class="num">折后金额</th><th>发货日期</th><th>计提</th></tr></thead><tbody>${lines||emptyRow(5)}</tbody></table></div>`);
}

async function openCommission(id) {
  const d=await api(`/api/finance/commissions/${encodeURIComponent(id)}`);
  const first=d.accrual_entries[0]?.detail;
  const orderName=d.order_name||first?.order_name||d.batches[0]?.data?.order_name||d.order_id;
  const status={pending:"待形成",accrued:"已应计",review:"待复核",eligible:"满足应结条件"};
  const info=[["订单",esc(orderName)],["销售",esc(d.staff_name)],["订单类型",esc(KIND[d.order_kind]||d.order_kind||"—")],
    ["下单日期",dateText(d.order_date)],["计佣基数",money(d.base_amount,d.currency)],["订单应计",money(d.commission_amount,d.currency)],
    ["回款状态",esc({paid:"已全额回款",partial:"部分回款",review:"待核对",pending:"待回款"}[d.payment_status]||"—")],
    ["应结月",esc(d.payable_month||"—")],["应结金额",money(d.settlement_amount,d.settlement_currency)],
    ["适用规则版本",esc(d.rule_version||"—")]].map(([k,v])=>`<div class="info-item"><label>${k}</label><div>${v}</div></div>`).join("");
  const accruals=d.accrual_entries.map(entry=>{
    const detail=entry.detail||{};
    return `<tr><td>${esc(detail.ci_no||entry.source_id)}</td><td>${esc(entry.period)}</td><td class="num">${money(detail.base,entry.currency)}</td>
      <td class="num">${money(entry.amount,entry.currency)}</td><td class="num">${money(entry.signing_fee,entry.signing_currency)}</td>
      <td><span class="tag ${entry.issues.length?"warn":"ok"}">${entry.issues.length?esc(entry.issues[0]):"已应计"}</span></td></tr>`;
  }).join("");
  const batches=d.batches.map(batch=>`<tr><td>${esc(batch.period)}</td><td>${esc(STATUS[batch.status]||batch.status)}</td>
    <td class="num">${money(batch.data?.payable_amount,batch.currency)}</td></tr>`).join("");
  openDrawer(`${orderName} · 统一佣金台账`,`<div class="drawer-section"><div class="tiny">${esc(d.commission_id)}</div>
    <div class="info-grid">${info}</div><button class="btn btn-mini" data-action="open-order" data-id="${esc(d.order_id)}">查看订单</button></div>
    <div class="drawer-section"><h3>订单应计明细 <span class="tag ${d.accrual_status==="review"?"warn":""}">${esc(status[d.accrual_status]||d.accrual_status)}</span></h3>
      <div class="table-wrap"><table><thead><tr><th>CI</th><th>应计月</th><th class="num">基数</th><th class="num">商品应计</th><th class="num">签约费</th><th>状态</th></tr></thead>
      <tbody>${accruals||emptyRow(6,"尚未形成 CI 应计")}</tbody></table></div></div>
    <div class="drawer-section"><h3>实际回款应结 <span class="tag ${d.settlement_status==="review"?"warn":d.settlement_status==="eligible"?"ok":""}">${esc(status[d.settlement_status]||d.settlement_status)}</span></h3>
      <p class="card-sub">订单应计按 CI 月归集；实际回款应结在全额回款月形成，两者共用上方人员、商品范围、费率与签约费规则。</p></div>
    ${batches?`<div class="drawer-section"><h3>历史结算记录</h3><div class="table-wrap"><table><thead><tr><th>期间</th><th>状态</th><th class="num">金额</th></tr></thead><tbody>${batches}</tbody></table></div></div>`:""}`);
}

async function exportMonthly() {
  const period=state.period;
  const response=await fetch(`/api/finance/settlements/export?${qs({period})}`);
  if (!response.ok) {
    const result=await response.json().catch(()=>null);
    throw new Error(result?.error||"导出暂时失败，请稍后重试");
  }
  const url=URL.createObjectURL(await response.blob());
  const link=document.createElement("a");
  link.href=url;
  link.download=`CRM佣金结算_${period}.xlsx`;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function usesLivePreview() {return state.syncPending||["dashboard","settlements","orders","exceptions"].includes(state.tab);}
function requestPreview(sync = false) {
  if (sync) {
    state.syncPending=true;
    state.syncGeneration=(state.syncGeneration||0)+1;
  }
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
        const generation=state.syncGeneration;
        const tab=state.tab, orders=tab==="orders"?{q:state.orderFilters.q}:undefined;
        const result=await api("/api/finance/preview/advance",{method:"POST",body:{period,unassigned:tab==="exceptions",orders}});
        if (state.period!==period||!usesLivePreview()) break;
        const now=Date.now();
        if (!result.again||result.phase?.phase==="ready"||now-lastRender>2250) {
          if (state.tab!=="rules") await guard(loadCurrent);
          lastRender=now;
        }
        if (!result.again) {
          if (generation===state.syncGeneration) state.syncPending=false;
          break;
        }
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

async function openLiveOrders(button) {
  const period=button.dataset.period,staff_id=button.dataset.staff,currency=button.dataset.currency;
  const d=await api(`/api/finance/preview/orders?${qs({period,staff_id,currency,page:button.dataset.page})}`);
  const attrs=`data-period="${esc(period)}" data-staff="${esc(staff_id)}" data-currency="${esc(currency)}"`;
  const rows=d.items.map(x=>`<tr><td><button class="btn btn-mini" data-action="open-order" data-id="${esc(x.order_id)}">${esc(x.order_name||x.order_id)}</button></td><td>${dateText(x.paid_at)}</td><td class="num">${money(x.commission,x.currency)}</td><td class="num">${money(x.settlement_amount,currency)}</td><td>${x.commission_id?`<button class="btn btn-mini" data-action="open-commission" data-id="${esc(x.commission_id)}">统一台账</button>`:"—"}</td></tr>`).join("");
  const pager=`<div class="pager"><button class="btn btn-mini" data-action="open-preview-orders" ${attrs} data-page="${d.page-1}" ${d.page<=1?"disabled":""}>上一页</button><span>第 ${d.page} 页 · 共 ${d.total} 笔</span><button class="btn btn-mini" data-action="open-preview-orders" ${attrs} data-page="${d.page+1}" ${d.page*d.size>=d.total?"disabled":""}>下一页</button></div>`;
  const status=freshness(d.preview);
  const amounts=[["商品佣金",d.summary.product_amount],["签约费",d.summary.signing_amount],["退款调整",d.summary.adjustment_amount],["应付佣金",d.summary.payable_amount]]
    .map(([label,amount])=>`<div class="info-item"><label>${label}</label><div>${money(amount,currency)}</div></div>`).join("");
  const adjustments=(d.summary.adjustments||[]).map(a=>`<tr><td><button class="btn btn-mini" data-action="open-order"
    data-id="${esc(a.order_id)}">${esc(a.order_name)}</button></td><td>${esc(a.reason)}</td><td class="num">${money(-a.applied,currency)}</td></tr>`).join("");
  openDrawer(`${d.summary.staff_name} · ${period}`,`<div class="drawer-section info-grid">${amounts}</div>
    ${status ? `<p class="card-sub">${esc(status)}</p>` : ""}<div class="table-wrap"><table><thead><tr><th>订单</th><th>回款日期</th><th class="num">商品佣金</th><th class="num">结算金额</th><th>台账</th></tr></thead><tbody>${rows||emptyRow(5)}</tbody></table></div>${pager}
    ${adjustments?`<div class="drawer-section"><h3>退款调整</h3><div class="table-wrap"><table><thead><tr><th>订单</th><th>原因</th><th class="num">调整金额</th></tr></thead><tbody>${adjustments}</tbody></table></div></div>`:""}`);
}
async function openBatch(id) {
  const d = await api(`/api/finance/settlements/${id}`);
  const b = d.batch, fx = parseJSON(b.fx_snapshot,{});
  const html = `<div class="drawer-section"><div class="info-grid">
    ${[["销售",esc(b.staff_name)],["期间",esc(b.period)],["状态",STATUS[b.status]],["原始应付",money(b.original_amount,b.currency)],["调整",money(b.adjustment_amount,b.currency)],["本期应付",money(b.payable_amount,b.currency)],["结转下月",money(b.pending_offset,b.currency)],["支付时间",dateTime(b.paid_at)],["支付编号",esc(b.payment_ref||"—")]].map(([l,v])=>`<div class="info-item"><label>${l}</label><div>${v}</div></div>`).join("")}</div></div>
    <div class="drawer-section"><h3>汇率快照</h3><div class="table-wrap"><table><thead><tr><th>币种对</th><th class="num">汇率</th><th>汇率日期</th><th>来源</th></tr></thead><tbody>${Object.entries(fx).map(([pair,v])=>`<tr><td>${esc(pair)}</td><td class="num">${fmt(v.rate,6)}</td><td>${esc(v.rate_date||"同币种")}</td><td>${esc(v.source_name)}</td></tr>`).join("")||emptyRow(4)}</tbody></table></div></div>
    <div class="drawer-section"><h3>订单与调整明细</h3><div class="table-wrap"><table><thead><tr><th>订单/调整</th><th>类型</th><th class="num">计佣净额(订单原币)</th><th class="num">商品佣金(订单原币)</th><th class="num">签约费</th><th class="num">结算金额</th><th>回款月</th></tr></thead><tbody>${d.lines.map(l=>{
      const detail=parseJSON(l.detail,{}); const isOrder=l.line_kind==="original";
      return `<tr class="${isOrder?"order-row":""}" ${isOrder?`data-action="open-order" data-id="${esc(l.order_id)}"`:""}><td>${esc(l.order_name)}<div class="tiny">${esc(l.source_batch_id?`来源批次 #${l.source_batch_id}`:l.order_id)}</div></td><td>${isOrder?kindTag(detail.order_kind):`<span class="tag warn">${l.line_kind.startsWith("refund")?"退款冲减":"人工调整"}</span>`}</td><td class="num">${money(l.net_base_usd,detail.source_currency||b.currency)}</td><td class="num">${money(l.commission_usd,detail.source_currency||b.currency)}</td><td class="num">${money(l.signing_fee,detail.signing_fee_currency||b.currency)}</td><td class="num strong">${money(l.amount,l.currency)}</td><td>${esc(l.paid_month||"—")}</td></tr>`;}).join("")||emptyRow(7)}</tbody></table></div></div>
    ${d.allocations?.length?`<div class="drawer-section"><h3>退款冲减分配</h3><div class="table-wrap"><table><thead><tr><th>调整编号</th><th class="num">本次冲减</th><th>时间</th></tr></thead><tbody>${d.allocations.map(a=>`<tr><td>#${a.adjustment_id}</td><td class="num">${money(a.amount,b.currency)}</td><td>${dateTime(a.created_at)}</td></tr>`).join("")}</tbody></table></div></div>`:""}
    <div class="drawer-section"><h3>操作记录</h3><div class="table-wrap"><table><thead><tr><th>时间</th><th>动作</th><th>操作人</th><th>详情</th></tr></thead><tbody>${(d.audit||[]).map(a=>`<tr><td>${dateTime(a.created_at)}</td><td>${esc(a.action)}</td><td>${esc(a.operator)}</td><td class="audit-detail">${esc(a.new_value||"—")}</td></tr>`).join("")||emptyRow(4)}</tbody></table></div></div>`;
  openDrawer(`${b.staff_name} · ${b.period}`,html);
}

function applyOrderFilters() {
  state.orderFilters={q:$("#orderSearch").value.trim(),order_kind:$("#orderKind").value,staff_id:$("#orderStaff").value};
  state.orderPage=1;
  return loadOrders().finally(()=>requestPreview());
}

async function loadOrders() {
  const period=state.period, page=state.orderPage, filters=state.orderFilters;
  const serial=state.orderRequest=(state.orderRequest||0)+1;
  const d=await api(`/api/finance/orders?${qs({page,period,...filters})}`);
  if (state.tab!=="orders"||state.period!==period||serial!==state.orderRequest) return;
  state.orderPage=d.page;
  state.orderPages=d.pages;
  $("#ordersCount").textContent=d.total===null?"":`共 ${d.total} 笔`;
  $("#ordersPage").textContent=d.pages===null?"":`第 ${d.pages?d.page:0} / ${d.pages} 页`;
  $('[data-action="orders-prev"]').disabled=!d.pages||d.page<=1;
  $('[data-action="orders-next"]').disabled=!d.pages||d.page>=d.pages;
  const people=(o,render)=>o.commissions.map(c=>`<div class="order-person">${render(c)}</div>`).join("");
  const rows=d.items.map(o=>`<tr>
    <td><button class="btn btn-mini" data-action="open-order" data-id="${esc(o.order_id)}">${esc(o.order_name||o.order_id)}</button></td>
    <td>${kindTag(o.commissions[0]?.order_kind,o.order_type)}</td>
    <td>${people(o,c=>esc(c.staff_name))}</td>
    <td class="num strong">${people(o,c=>`${money(c.commission_usd,c.currency)}${c.signing_fee?` <span class="muted">+ 签约费 ${money(c.signing_fee,c.signing_fee_currency)}</span>`:""}`)}</td>
    <td>${esc(o.commissions[0]?.paid_month||"—")}</td>
    <td>${people(o,c=>`<span class="tag ${c.eligible?"ok":""}">${c.eligible?"可结算":c.payment_status==="partial"?"部分回款":"暂不可结算"}</span>`)}</td>
  </tr>`).join("");
  $("#ordersTable").innerHTML=`<thead><tr><th>订单</th><th>类型</th><th>销售</th><th class="num">应计佣金</th><th>全额回款月</th><th>状态</th></tr></thead>
    <tbody>${rows||emptyRow(6,d.error|| (d.phase==="ready"?"暂无匹配订单":"正在更新订单…"))}</tbody>`;
}
function reviewControl(code) {
  if (code === "kit_review" || code === "kit_scope_review") {
    return `<label>复核结果<select class="input review-resolution"><option value="">请选择</option>${code==="kit_scope_review"?'<option value="non_kit">确认无需套装校验</option>':""}<option value="special">批准按特殊首包结算</option></select></label>`;
  }
  if (code === "missing_paid_at") return `<label>最终回款日期<input class="input review-resolution" type="date" /></label>`;
  if (code === "unknown_sku") return `<span class="tiny">确认 SKU 边界后批准；请填写判断依据</span>`;
  return "";
}
function reviewBoxes(orderId, exceptions) {
  const reviewable = new Set(["kit_review","kit_scope_review","missing_paid_at","unknown_sku"]);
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
  const kitCheck = d.commissions[0]?.kit_check;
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
        ${c.commission_id?`<button class="btn btn-mini" data-action="open-commission" data-id="${esc(c.commission_id)}">查看统一台账</button><br>`:""}
        <code>折后计佣净额 ${money(c.net_base_usd,c.currency)} × ${c.rate==null?"—":(c.rate*100).toFixed(2)+"%"} = ${money(pre,c.currency)}</code><br>
        ${c.commission_rule?`<span class="tiny">适用费率 · ${c.commission_rule.effective_at?dateTime(c.commission_rule.effective_at):"首版"}</span><br>`:""}
        退款冲减 ${money(c.refund_before_usd,c.currency)} · 当前应计 ${money(c.commission_usd,c.currency)}${c.signing_fee?` · 签约费 ${money(c.signing_fee,c.signing_fee_currency)}`:""}<br>
        ${c.eligible?`<span class="tag ok">${esc(c.paid_month)} 可结算</span>`:`<span class="tag warn">暂不可结算</span>`} ${exceptionTags(c.exceptions)}</div>
        ${reviewBoxes(o.order_id,c.exceptions)}`;}).join("")||'<div class="empty">尚未重算应计佣金</div>'}</div>
    ${kitCheck?.differences?.length? `<div class="drawer-section"><h3>套装数量差异 · ${esc(kitCheck.option)}</h3><div class="table-wrap"><table><thead><tr><th>SKU</th><th class="num">PRD 数量</th><th class="num">订单数量</th></tr></thead><tbody>${kitCheck.differences.map(row=>`<tr><td>${esc(row.sku)}</td><td class="num">${fmt(row.expected,0)}</td><td class="num">${fmt(row.actual,0)}</td></tr>`).join("")}</tbody></table></div></div>`:""}
    <div class="drawer-section"><h3>订单行与折扣</h3><div class="table-wrap"><table><thead><tr><th>SKU / 商品</th><th class="num">数量</th><th class="num">金额 ${esc(o.currency||"")}</th><th class="num">折扣 ${esc(o.currency||"")}</th><th class="num">折后 ${esc(o.currency||"")}</th><th>计佣</th><th>销售</th></tr></thead><tbody>${d.lines.map(l=>`<tr><td>${esc(l.sku||"—")}<div class="tiny">${esc(l.title||"")}</div></td><td class="num">${fmt(l.qty,0)}</td><td class="num">${fmt(l.gross_order_currency)}</td><td class="num">${fmt(l.discount_order_currency)}</td><td class="num">${fmt(l.net_order_currency)}</td><td>${commissionable.has(l.line_id)?'<span class="tag ok">计佣</span>':'<span class="tag">不计</span>'}</td><td>${esc(staffNames[l.consultant_id]||l.consultant_id||"—")}</td></tr>`).join("")||emptyRow(7)}</tbody></table></div></div>
    <details class="drawer-section order-invoices" data-invoice-order="${esc(o.order_id)}"><summary>发票</summary><div class="invoice-results" aria-live="polite"></div></details>
    ${d.refunds.length ? `<div class="drawer-section"><h3>退款明细</h3><div class="table-wrap"><table>
      <thead><tr><th>退款单</th><th>商品</th><th class="num">数量</th><th class="num">退款金额</th><th>日期</th></tr></thead>
      <tbody>${d.refunds.map(r=>`<tr><td>${esc(r.cn_no||"—")}</td><td>${esc(r.sku||r.description||"—")}</td><td class="num">${fmt(r.qty)}</td><td class="num">${r.refund_amount==null?"—":money(r.refund_amount,o.currency)}</td><td>${dateText(r.created_at)}</td></tr>`).join("")}</tbody>
    </table></div></div>` : ""}
    ${d.reviews.length?`<div class="drawer-section"><h3>复核留痕</h3><div class="table-wrap"><table><thead><tr><th>异常</th><th>结论</th><th>备注</th><th>操作人 / 时间</th></tr></thead><tbody>${d.reviews.map(r=>`<tr><td>${esc(EXCEPTIONS[r.review_type]||r.review_type)}</td><td>${r.decision==="approved"?"已批准":"不通过"}</td><td class="wrap">${esc(r.note||"—")}</td><td>${esc(r.reviewed_by)}<div class="tiny">${dateTime(r.reviewed_at)}</div></td></tr>`).join("")}</tbody></table></div></div>`:""}
    ${d.batches.length?`<div class="drawer-section"><h3>历史结算记录</h3><div class="table-wrap"><table><thead><tr><th>期间</th><th>销售</th><th class="num">金额</th><th></th></tr></thead><tbody>${d.batches.map(b=>`<tr><td>${esc(b.period)}</td><td>${esc(b.staff_name)}</td><td class="num">${money(b.amount,b.currency)}</td><td><button class="btn btn-mini" data-action="open-batch" data-id="${b.batch_id}">查看记录</button></td></tr>`).join("")}</tbody></table></div></div>`:""}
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
async function loadInvoices(details) {
  if (!details.open||["loading","loaded"].includes(details.dataset.state)) return;
  details.dataset.state="loading";
  const output=details.querySelector(".invoice-results");
  output.textContent="正在读取发票…";
  try {
    const id=encodeURIComponent(details.dataset.invoiceOrder);
    const d=await api(`/api/finance/orders/${id}/invoices`);
    const status={paid:"已付",partial:"部分付款",cancelled:"已取消",pending:"待核对"};
    const rows=[...d.payment_invoices.map(x=>({...x,type:"PI",number:x.pi_no})),
      ...d.commercial_invoices.map(x=>({...x,type:"CI",number:x.ci_no}))];
    const table=rows.length?`<div class="table-wrap"><table><thead><tr><th>类型</th><th>发票号</th><th>状态</th><th>记录日期</th></tr></thead>
      <tbody>${rows.map(r=>`<tr><td>${r.type}</td><td>${esc(r.number||"—")}</td><td>${esc(status[r.payment_status]||"待核对")}</td><td>${dateText(r.created_at)}</td></tr>`).join("")}</tbody></table></div>`:"";
    const message=d.unavailable.length?`${d.unavailable.join("、")} 发票暂无法读取`:rows.length?"":"此订单在飞书 CRM 中暂无关联 PI 或 CI";
    output.innerHTML=table+(message?`<p class="muted">${esc(message)}</p>`:"");
    details.dataset.state=d.unavailable.length?"retry":"loaded";
  } catch {
    output.textContent="发票暂无法读取";
    details.dataset.state="retry";
  }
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
  const d=await api("/api/finance/rules/staff");
  state.staffDirectory=d.directory||[];
  state.staffRules=d.items;
  const items=[...d.items].sort((a,b)=>Number(b.configured)-Number(a.configured)||a.staff_name.localeCompare(b.staff_name));
  const rows=items.map(r=>`<tr><td class="strong">${esc(r.staff_name)}</td>
    <td class="num">${(r.starter_rate*100).toFixed(2)}%</td><td class="num">${(r.reorder_rate*100).toFixed(2)}%</td>
    <td class="num">${money(r.signing_fee,r.signing_fee_currency)}</td><td>${esc(r.settlement_currency)}</td>
    <td><span class="tag ${r.configured?"ok":"warn"}">${r.configured?"已生效":"待绑定"}</span></td>
    <td><div class="row-actions"><button class="btn btn-mini" data-action="edit-staff-rule" data-id="${esc(r.rule_id)}">${r.configured?"编辑":"绑定 CRM"}</button>
      ${r.configured?`<button class="btn btn-mini" data-action="staff-rule-history" data-id="${esc(r.staff_id)}">变更记录</button>`:""}</div></td></tr>`).join("");
  $("#staffRulesTable").innerHTML=`<thead><tr><th>销售</th><th class="num">首包比例</th><th class="num">Reorder 比例</th>
    <th class="num">签约费</th><th>结算币种</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows||emptyRow(7)}</tbody>`;
}

async function openStaffRuleHistory(staffId) {
  const staff=state.staffRules.find(rule=>rule.staff_id===staffId);
  const {items}=await api("/api/finance/rules/staff/history?"+qs({staff_id:staffId}));
  const rate=value=>value==null?"—":(value*100).toFixed(2)+"%";
  const formatFields=rule=>[
    ["首包比例",rate(rule?.starter_rate)],
    ["Reorder 比例",rate(rule?.reorder_rate)],
    ["签约费",money(rule?.signing_fee,rule?.signing_fee_currency)],
    ["结算币种",esc(rule?.settlement_currency||"—")],
    ["备注",esc(rule?.note||"—")],
  ];
  const rows=items.map(change=>{
    const before=formatFields(change.before),after=formatFields(change.after);
    const fields=after.map(([label,value],i)=>[label,before[i][1],value])
      .filter(([,start,end])=>start!==end);
    return `<tr><td>${dateTime(change.created_at)}</td><td>${change.actor==="system:staff-presets"?"系统配置":esc(change.actor)}</td>
      <td>${fields.map(([label])=>`<div>${label}</div>`).join("")||"规则绑定"}</td>
      <td>${fields.map(([,value])=>`<div>${value}</div>`).join("")||"—"}</td>
      <td>${fields.map(([,,value])=>`<div>${value}</div>`).join("")||"—"}</td></tr>`;
  }).join("");
  openDrawer(`${staff?.staff_name||"销售"} · 变更记录`,`<div class="drawer-section"><div class="table-wrap"><table>
    <thead><tr><th>时间</th><th>操作人</th><th>字段</th><th>修改前</th><th>修改后</th></tr></thead>
    <tbody>${rows||emptyRow(5,"暂无变更记录")}</tbody></table></div></div>`);
}

function openStaffRule(rule) {
  const r=rule||{};
  const taken=new Set((state.staffRules||[]).filter(p=>p.configured).map(p=>p.staff_id));
  const names=(state.staffDirectory||[]).filter(p=>!taken.has(p.staff_id)).map(p=>
    `<option value="${esc(p.staff_id)}" ${p.staff_id===r.staff_id?"selected":""}>${esc(p.name)}</option>`).join("");
  const staffField=r.configured
    ? `<input name="staff_id" type="hidden" value="${esc(r.staff_id)}">`
    : `<label class="span-2">CRM 销售<select name="staff_id" class="input" required><option value="">选择销售</option>${names}</select></label>
       <input name="preset_name" type="hidden" value="${esc(r.preset_name||"")}">`;
  const currencies=selected=>["EUR","USD",selected].filter((c,i,values)=>c&&values.indexOf(c)===i)
    .map(c=>`<option ${c===selected?"selected":""}>${esc(c)}</option>`).join("");
  const html=`<form id="staffRuleForm" class="form-grid">${staffField}
    <label>首包佣金比例（%）<input name="starter_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule?r.starter_rate*100:""}" required /></label>
    <label>Reorder 比例（%）<input name="reorder_rate" class="input" type="number" min="0" max="100" step="0.01" value="${rule?r.reorder_rate*100:""}" required /></label>
    <label>新店签约费<input name="signing_fee" class="input" type="number" min="0" step="0.01" value="${rule?r.signing_fee:""}" required /></label>
    <label>签约费币种<select name="signing_fee_currency" class="input">${currencies(r.signing_fee_currency||"EUR")}</select></label>
    <label>结算币种<select name="settlement_currency" class="input">${currencies(r.settlement_currency||"EUR")}</select></label>
    <label class="span-2">备注<textarea name="note" class="input">${esc(r.note||"")}</textarea></label>
    <div class="form-actions span-2"><button class="btn btn-primary" type="submit">保存</button><button class="btn" type="button" data-action="close-drawer">取消</button></div></form>`;
  openDrawer(rule?`${r.staff_name} · ${r.configured?"编辑费率":"绑定 CRM"}`:"新增费率",html);
}

async function syncStaff(force = false) {
  const changed=await loadMeta();
  if (!changed&&!force) return;
  try {await loadCurrent();}
  finally {requestPreview(true);}
}

async function saveStaffRule(form) {
  const data=Object.fromEntries(new FormData(form).entries());
  data.starter_rate=Number(data.starter_rate)/100;
  data.reorder_rate=Number(data.reorder_rate)/100;
  data.signing_fee=Number(data.signing_fee);
  const button=form.querySelector('[type="submit"]');
  button.disabled=true;
  try {
    await api("/api/finance/rules/staff",{method:"POST",body:data});
    closeDrawer();
    toast("费率已保存，正在更新结算");
    staffChannel?.postMessage("updated");
    await syncStaff(true);
  } finally {button.disabled=false;}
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
    if (action === "open-accrual") return openAccrual(el.dataset.id);
    if (action === "open-commission") return openCommission(el.dataset.id);
    if (action === "accruals-prev") {if(state.accrualPage>1) state.accrualPage--; return loadAccruals();}
    if (action === "accruals-next") {if(state.accrualPage<state.accrualPages) state.accrualPage++; return loadAccruals();}
    if (action === "export-period") return exportMonthly();
    if (action === "open-batch") return openBatch(el.dataset.id);
    if (action === "load-orders") return applyOrderFilters();
    if (action === "orders-prev") { if(state.orderPage>1)state.orderPage--; return loadOrders(); }
    if (action === "orders-next") { if(state.orderPage<state.orderPages)state.orderPage++; return loadOrders(); }
    if (action === "open-order") return openOrder(el.dataset.id);
    if (action === "review-order") return reviewOrder(el);
    if (action === "manual-adjustment") return manualAdjustment(el.dataset.id);
    if (action === "load-exceptions") { state.exceptionPage=1; return loadExceptions(); }
    if (action === "exceptions-prev") { if(state.exceptionPage>1)state.exceptionPage--; return loadExceptions(); }
    if (action === "exceptions-next") { if(state.exceptionPage*state.exceptionSize<(state.exceptionTotal||0))state.exceptionPage++; return loadExceptions(); }
    if (action === "new-staff-rule") return openStaffRule();
    if (action === "edit-staff-rule") return openStaffRule(state.staffRules.find(r=>String(r.rule_id)===el.dataset.id));
    if (action === "staff-rule-history") return openStaffRuleHistory(el.dataset.id);
  });
});
document.addEventListener("toggle",event=>{
  if (event.target.matches?.(".order-invoices")) void loadInvoices(event.target);
},true);
staffChannel?.addEventListener("message",()=>guard(()=>syncStaff(true)));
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
  state.accrualPage=1;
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
$("#orderSearch").addEventListener("keydown",e=>{if(e.key==="Enter")guard(applyOrderFilters);});
$("#exceptionSearch").addEventListener("keydown",e=>{if(e.key==="Enter"){state.exceptionPage=1;guard(loadExceptions);}});

(async function init(){
  state.period = new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  $("#globalPeriod").value = state.period;
  void guard(loadMeta);
  $("#settlementStaff").addEventListener("change",()=>guard(loadSettlements));
  $("#accrualStaff").addEventListener("change",()=>guard(()=>{state.accrualPage=1;return loadAccruals();}));
  $("#trendCurrency").addEventListener("change",event=>{state.trendCurrency=event.target.value;renderTrend();});
  $("#exceptionType").addEventListener("change",()=>guard(async()=>{state.exceptionPage=1;await loadExceptions();requestPreview();}));
  document.addEventListener("visibilitychange",()=>{if (!document.hidden) requestPreview();});
  setInterval(requestPreview,60000);
  setInterval(()=>{if (!document.hidden) void guard(syncStaff);},5000);
  const tab=location.hash.slice(1);
  await guard(()=>activate(tab==="payments"?"settlements":Object.hasOwn(TITLES,tab)?tab:"dashboard"));
})();

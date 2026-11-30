import { AppError, monthCheck } from "./crm.js";
import { all, applicableStaff, configuredPeople, ensurePresetStaff, one, readJson, round, run, staffRevision, staffRevisionSQL, visibleAdjustment, visibleBatch } from "./finance.js";
import { orderScope } from "./order-scope.js";
import { collectCarryRefunds } from "./settlements.js";
import { UNASSIGNED, categories, checkRules, checkSources, ensureMonths, exceptionGroups, hasCurrentKitPolicy, lease, monthWindow, processMonth, queueKitPreviews, repriceStaff, scanMonth } from "./preview-store.js";

const previewRow=(db,period)=>one(db,`SELECT m.*,(SELECT count(*) FROM preview_queue q WHERE q.period=m.period) AS remaining
  FROM preview_month m WHERE m.period=?`,period);
const info = row=>({
  phase:row?.phase||"scan",version:row?.version||0,refreshed_at:row?.refreshed_at||null,
  stale:!!row?.summary&&row.phase!=="ready",error:row?.error||null,scanned:row?.scanned||0,
  expected:row?.expected??null,remaining:row?.remaining??null,
});
const getSummary = row=>row?.summary?readJson(row.summary):null;
const currentSummary = (row,rev)=>row?.staff_rev===rev ? getSummary(row) : null;
const refreshInfo = (row,rev)=>row&&row.staff_rev!==rev&&row.phase==="ready" ? {...info(row),phase:"work",stale:true} : info(row);
const staffedItem = applicableStaff("i.staff_id");
const itemSource = `FROM preview_item i JOIN preview_order p ON p.period=i.period AND p.order_id=i.order_id
  WHERE i.period=? AND ${staffedItem}`;
const issueRows=`WITH issue_items AS (
  SELECT p.order_id,p.period,json_extract(e.value,'$.code') AS code,json_extract(e.value,'$.message') AS message,
    json_extract(?, '$.'||json_extract(e.value,'$.code')) AS category
  FROM preview_order p JOIN preview_item i ON i.period=p.period AND i.order_id=p.order_id
  JOIN json_each(i.data,'$.exceptions') e
  WHERE p.period IN (?,?) AND ${staffedItem}
    AND (p.period!='unassigned' OR json_extract(e.value,'$.code')='missing_paid_at')
    AND json_extract(e.value,'$.code') NOT IN ('missing_staff','missing_rate')
  UNION ALL
  SELECT p.order_id,p.period,'missing_fx','缺少月度汇率：'||(SELECT group_concat(value,'、') FROM json_each(i.data,'$.missing_fx')),'rules'
  FROM preview_order p JOIN preview_item i ON i.period=p.period AND i.order_id=p.order_id
  WHERE p.period=? AND p.period!='unassigned' AND ${staffedItem} AND json_array_length(i.data,'$.missing_fx')>0
) `;
const issueArgs = period=>[JSON.stringify(categories),period,UNASSIGNED,period];

async function adjustments(db,period,sid,currency,projected=[]) {
  const [rows,previous,applied]=await Promise.all([
    all(db,`SELECT a.*,coalesce((SELECT sum(l.amount) FROM allocation l JOIN batch b ON b.batch_id=l.batch_id
      WHERE l.adjustment_id=a.adjustment_id AND b.period<?),0) AS archived_applied
      FROM adjustment a WHERE staff_id=? AND currency=? AND event_month<=? AND ${visibleAdjustment}
      AND (a.refund_key IS NULL OR EXISTS(SELECT 1 FROM batch b WHERE b.status='paid'
        AND b.batch_id=json_extract(a.data,'$.source_batch_id')))`,period,sid,currency,period),
    all(db,`SELECT j.value AS item FROM preview_month p,json_each(p.summary,'$.projected') j
    WHERE p.period<? AND json_extract(j.value,'$.staff_id')=? AND json_extract(j.value,'$.currency')=?
      AND p.period NOT LIKE 'orders%' AND EXISTS(SELECT 1 FROM batch b
        WHERE b.batch_id=json_extract(j.value,'$.source_batch_id') AND b.status='paid' AND ${visibleBatch})`,period,sid,currency),
    all(db,`SELECT json_extract(i.value,'$.refund_key') AS refund_key,
      json_extract(i.value,'$.adjustment_id') AS adjustment_id,sum(json_extract(i.value,'$.applied')) AS amount
      FROM preview_month p,json_each(p.summary,'$.rows') r,json_each(r.value,'$.adjustments') i
      WHERE p.period<? AND p.period NOT LIKE 'orders%' AND json_extract(p.summary,'$.calculation_only')=1
        AND json_extract(r.value,'$.staff_id')=? AND json_extract(r.value,'$.currency')=?
        AND NOT EXISTS(SELECT 1 FROM allocation l JOIN batch b ON b.batch_id=l.batch_id
          WHERE b.period=p.period AND l.adjustment_id=json_extract(i.value,'$.adjustment_id'))
      GROUP BY refund_key,adjustment_id`,period,sid,currency),
  ]);
  const known=new Set(rows.map(row=>row.refund_key).filter(Boolean));
  const open=new Map([...previous.map(r=>readJson(r.item)),...projected
    .filter(r=>r.staff_id===sid&&r.currency===currency&&r.event_month<=period)]
    .filter(r=>!known.has(r.refund_key)).map(r=>[r.refund_key,r]));
  const used=new Map();
  for (const a of applied) {
    const key=a.refund_key||a.adjustment_id;
    used.set(key,(used.get(key)||0)+a.amount);
  }
  return [...rows.map(r=>({...r,...readJson(r.data)})),...open.values()]
    .map(r=>({...r,remaining_amount:round(r.amount-(r.archived_applied||0)-(used.get(r.refund_key||r.adjustment_id)||0))}))
    .filter(r=>r.remaining_amount>0)
    .sort((a,b)=>a.event_month.localeCompare(b.event_month)||(a.adjustment_id||Number.MAX_SAFE_INTEGER)-(b.adjustment_id||Number.MAX_SAFE_INTEGER));
}

function costPlan(amount,rows) {
  let remaining=round(amount);
  const used=rows.flatMap(a=>{
    const applied=round(Math.min(remaining,a.remaining_amount));
    remaining=round(remaining-applied);
    return applied>0?[{adjustment_id:a.adjustment_id??null,refund_key:a.refund_key??null,order_id:a.order_id,
      source_batch_id:a.source_batch_id??null,reason:a.reason,applied,order_name:"退款冲减 · "+a.order_id}]:[];
  });
  return {payable_amount:remaining,adjustment_amount:-round(amount-remaining),
    pending_offset:round(rows.reduce((n,a)=>n+a.remaining_amount,0)-(amount-remaining)),adjustments:used};
}

function refundPlan(summary) {
  const used=(summary?.calculation_only?summary.rows:[]).flatMap(r=>r.adjustments||[])
    .map(x=>[x.refund_key||x.adjustment_id,x.applied]);
  return JSON.stringify([summary?.projected||[],used]);
}

async function summarize(crm,db,period,rev) {
  const existing=await previewRow(db,period);
  if (existing?.staff_rev!==rev) await repriceStaff(db,period);
  const [stats,originals,byStaff,issueCount]=await Promise.all([
    one(db,`SELECT count(DISTINCT i.order_id) AS source,count(DISTINCT CASE WHEN i.eligible=1 THEN i.order_id END) AS eligible
      ${itemSource}`,period),
    all(db,`SELECT i.currency,round(sum(json_extract(i.data,'$.commission_usd')),2) AS amount,count(*) AS orders
      ${itemSource} AND i.eligible=1 AND i.currency IS NOT NULL GROUP BY i.currency ORDER BY i.currency`,period),
    all(db,`SELECT i.staff_id,max(json_extract(i.data,'$.staff_name')) AS staff_name,
      json_extract(i.data,'$.settlement_currency') AS currency, count(*) AS order_count,
      sum(CASE WHEN json_type(i.data,'$.settlement_amount') IS NULL THEN 1 ELSE 0 END) AS unconverted,
      round(sum(json_extract(i.data,'$.settlement_product')),2) AS product,
      round(sum(json_extract(i.data,'$.settlement_amount')),2) AS amount
      ${itemSource} AND i.eligible=1 GROUP BY i.staff_id,currency ORDER BY staff_name,currency`,period),
    one(db,issueRows+"SELECT count(DISTINCT order_id) AS count FROM issue_items WHERE period=? AND category IS NOT NULL",...issueArgs(period),period),
  ]);
  const fx=await all(db,`SELECT DISTINCT i.staff_id,f.value AS currency FROM preview_item i
    JOIN preview_order p ON p.period=i.period AND p.order_id=i.order_id JOIN json_each(i.data,'$.missing_fx') f
    WHERE i.period=? AND i.eligible=1 AND ${staffedItem} ORDER BY i.staff_id,currency`,period);
  const currenciesPerStaff=new Map();
  for (const row of byStaff) currenciesPerStaff.set(row.staff_id,(currenciesPerStaff.get(row.staff_id)||0)+1);
  const prior=refundPlan(getSummary(existing));
  const projected=period===UNASSIGNED?[]:await collectCarryRefunds(crm,db,period);
  const rows=[];
  for (const group of byStaff) {
    const missing_fx=fx.filter(x=>x.staff_id===group.staff_id).map(x=>x.currency);
    const mixed=currenciesPerStaff.get(group.staff_id)>1;
    const amount=group.unconverted||mixed?null:round(group.amount||0);
    const ledger=await adjustments(db,period,group.staff_id,group.currency,projected);
    const extra=amount===null?{payable_amount:null,adjustment_amount:null,pending_offset:null,adjustments:[]}:costPlan(amount,ledger);
    rows.push({period,status:"preview",staff_id:group.staff_id,staff_name:group.staff_name,currency:group.currency,
      order_count:group.order_count,original_amount:amount,
      product_amount:amount===null?null:group.product,signing_amount:amount===null?null:round(amount-(group.product||0)),
      missing_fx,mixed,...extra});
  }
  const checkedAt=Date.now();
  const summary={rows,originals,eligible:stats.eligible,orders:stats.source,exceptions:issueCount.count,projected,calculation_only:true};
  const saved=await run(db,`UPDATE preview_month SET summary=?,version=version+1,phase='ready',refreshed_at=?,error=NULL,retry_at=0,staff_rev=?
    WHERE period=? AND NOT EXISTS(SELECT 1 FROM preview_queue WHERE period=?) AND (${staffRevisionSQL})=?`,
    JSON.stringify(summary),
    checkedAt,rev,period,period,rev);
  if (saved.meta.changes&&period!==UNASSIGNED&&prior!==refundPlan(summary)) {
    await run(db,"UPDATE preview_month SET phase='work' WHERE phase='ready' AND period>? AND period!='unassigned' AND period NOT LIKE 'orders%'",period);
  }
}

export async function advance(crm,db,period,unassignedFirst=false,orderQuery=null) {
  monthCheck(period);
  return lease(db,async()=>{
    await ensurePresetStaff(crm,db);
    const browse=orderQuery&&(await configuredPeople(db)).length?await orderScope(period,orderQuery):null;
    await ensureMonths(db,period);
    if (browse) await run(db,"INSERT OR IGNORE INTO preview_month(period) VALUES(?)",browse.id);
    const rev=await staffRevision(db);
    await queueKitPreviews(db);
    await checkRules(db);
    await run(db,"UPDATE preview_month SET phase='work' WHERE phase='ready' AND staff_rev<>? AND period NOT LIKE 'orders%'",rev);
    const live=await checkSources(crm,db);
    const priorities=unassignedFirst?[period,UNASSIGNED,...monthWindow(period).slice(1)]:[...monthWindow(period),UNASSIGNED];
    if (browse) priorities.unshift(browse.id);
    const other=await all(db,"SELECT period FROM preview_month WHERE phase!='ready' AND period NOT LIKE 'orders%' ORDER BY period DESC");
    for (const {period} of other) if (!priorities.includes(period)) priorities.push(period);
    const stages=await all(db,`SELECT m.* FROM json_each(?) p JOIN preview_month m ON m.period=p.value
       WHERE m.phase!='ready' AND retry_at<=? ORDER BY p.key`,JSON.stringify(priorities),Date.now());
    const next=stages[0];
    if (!next) return {again:live.again,checked_at:live.checked_at,source_error:live.error,scope:null};
    try {
      const browsing=next.period===browse?.id?browse:null;
      if (next.phase==="scan") await scanMonth(crm,db,next,browsing);
      else if (!await processMonth(crm,db,next.period,browsing)) {
        if (browsing) await run(db,"UPDATE preview_month SET phase='ready',error=NULL,retry_at=0,refreshed_at=? WHERE period=?",Date.now(),next.period);
        else await summarize(crm,db,next.period,rev);
      }
      return {again:true,checked_at:live.checked_at,source_error:live.error,scope:next.period,phase:info(await previewRow(db,next.period))};
    } catch (error) {
      const message=error instanceof AppError?error.message:"读取或计算暂时失败";
      console.error("Settlement preview step failed",next.phase,error?.name);
      await run(db,"UPDATE preview_month SET error=?,retry_at=? WHERE period=?",message,Date.now()+60000,next.period);
      return {again:true,checked_at:live.checked_at,source_error:live.error,scope:next.period,phase:info(await previewRow(db,next.period))};
    }
  });
}

async function lastCheck(db) {
  const row=await one(db,"SELECT min(through_at) AS checked, max(retry_at) AS retry FROM preview_feed");
  return {checked_at:row.checked??null,source_error:row.retry>Date.now()?"CRM 检查暂未完成":null};
}

async function trend(db,period,rev) {
  const months=monthWindow(period);
  const cached=await all(db,`SELECT m.* FROM preview_month m JOIN json_each(?) p ON p.value=m.period`,JSON.stringify(months));
  const byMonth=new Map(cached.map(r=>[r.period,r]));
  const missing=months.filter(p=>!currentSummary(byMonth.get(p),rev));
  const snapshots=missing.length?await all(db,`SELECT b.period,json_extract(j.data,'$.currency') AS currency,
    round(sum(json_extract(j.data,'$.commission_usd')),2) AS amount
    FROM batch b JOIN json_each(?) p ON p.value=b.period
    JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id AND j.eligible=1
    WHERE json_extract(j.data,'$.currency') IS NOT NULL AND ${visibleBatch} GROUP BY b.period,currency`,JSON.stringify(missing)):[];
  return months.reverse().map(month=>{
    const snapshot=byMonth.get(month), summary=currentSummary(snapshot,rev);
    const prior=snapshots.filter(r=>r.period===month);
    return {period:month,...refreshInfo(snapshot,rev),known:!!summary||prior.length>0,source:summary?"crm":prior.length?"batch":null,
      amounts:Object.fromEntries((summary?.originals||prior).map(r=>[r.currency,r.amount]))};
  });
}

export async function overviewPreview(db,period) {
  monthCheck(period);
  const rev=await staffRevision(db);
  const [row,settlement,months]=await Promise.all([
    previewRow(db,period),settlementPreview(db,new URLSearchParams({period}),rev),trend(db,period,rev),
  ]);
  const summary=currentSummary(row,rev);
  const offsets=new Map();
  for (const entry of summary?.rows||[]) {
    if (entry.pending_offset>0) offsets.set(entry.currency,round((offsets.get(entry.currency)||0)+entry.pending_offset));
  }
  return {period,preview:refreshInfo(row,rev),checked_at:settlement.checked_at,source_error:settlement.source_error,
    accrued:{orders:summary?.orders??null,items:summary?.originals||[]},
    paid_orders:summary?.orders??null,
    eligible:{orders:summary?.eligible??null,items:summary?.originals||[]},
    open_exceptions:summary?.exceptions??null,batches:settlement.items,trend:months,
    pending_refund:{items:[...offsets].map(([currency,amount])=>({currency,amount})),count:offsets.size}};
}

export async function settlementPreview(db,q,revision) {
  const period=monthCheck(q.get("period"));
  const [month,update,rev,kitCurrent]=await Promise.all([
    previewRow(db,period),lastCheck(db),revision??staffRevision(db),hasCurrentKitPolicy(db)]);
  const ready=refreshInfo(month,rev);
  const summary=currentSummary(month,rev);
  if ((!kitCurrent||!summary?.calculation_only)&&ready.phase==="ready") Object.assign(ready,{phase:"work",stale:true});
  const items=(summary?.rows||[]).filter(x=>!q.get("staff_id")||q.get("staff_id")===x.staff_id)
    .sort((a,b)=>a.currency.localeCompare(b.currency)||String(a.staff_name||"").localeCompare(String(b.staff_name||"")));
  return {preview:ready,...update,items,total:items.length};
}

export async function previewDetails(db,q) {
  const period=monthCheck(q.get("period"));
  const staff=q.get("staff_id");
  if (!staff) throw new AppError("请选择销售");
  const [month,rev]=await Promise.all([previewRow(db,period),staffRevision(db)]);
  const details=(currentSummary(month,rev)?.rows||[]).find(r=>r.staff_id===staff&&(!q.get("currency")||r.currency===q.get("currency")));
  if (!details) throw new AppError("没有可查看的预览",404);
  const page=Math.max(1,Math.min(10000,Number.parseInt(q.get("page"),10)||1));
  const size=40;
  const where=`${itemSource} AND i.staff_id=? AND i.eligible=1 AND json_extract(i.data,'$.settlement_currency')=?`;
  const params=[period,staff,details.currency];
  const [records,count]=await Promise.all([all(db,`SELECT i.data ${where}
    ORDER BY p.paid_at,i.order_id LIMIT ? OFFSET ?`,...params,size,(page-1)*size),
    one(db,`SELECT count(*) AS count ${where}`,...params)]);
  return {summary:details,preview:info(month),page,size,total:count.count,
    items:records.map(row=>{
      const data=readJson(row.data);
      return {commission_id:data.commission_id,order_id:data.order_id,order_name:data.order_name,currency:data.currency,paid_at:data.paid_at,
        commission:data.commission_usd,settlement_amount:data.settlement_amount??null};
    })};
}

export async function listExceptions(db,q) {
  const period=monthCheck(q.get("period"));
  const group=q.get("type")||"";
  if (group&&!exceptionGroups.some(r=>r.id===group)) throw new AppError("请选择有效的异常分类");
  const search=(q.get("q")||"").trim().toLowerCase().slice(0,150);
  const page=Math.max(1,Math.min(10000,Number.parseInt(q.get("page"),10)||1));
  const size=Math.min(60,Math.max(8,Number.parseInt(q.get("size"),10)||30));
  const category=group?" AND i.category=?":"";
  const where=["p.period IN(?, 'unassigned')",`EXISTS(SELECT 1 FROM issue_items i WHERE i.order_id=p.order_id
    AND i.period=p.period AND i.category IS NOT NULL${category})`];
  const args=[...issueArgs(period),period,...(group?[group]:[])];
  if (search) {where.push("(instr(lower(p.order_id),?)>0 OR instr(lower(coalesce(p.order_name,'')),?)>0)");args.push(search,search);}
  const scope=where.join(" AND ");
  const [count,rows,month,unassigned]=await Promise.all([
    one(db,issueRows+`SELECT count(DISTINCT p.order_id) AS count FROM preview_order p WHERE ${scope}`,...args),
    all(db,issueRows+`SELECT p.order_id,p.order_name,p.kind,p.period,p.paid_at,
      (SELECT json_group_array(json_object('code',code,'message',message,'group',category,'blocking',json('true'))) FROM (
        SELECT DISTINCT code,message,category FROM issue_items WHERE order_id=p.order_id AND period=p.period AND category IS NOT NULL
      )) AS issues
      FROM preview_order p WHERE ${scope}
      GROUP BY p.order_id ORDER BY p.paid_at IS NULL DESC,p.paid_at DESC,p.order_id DESC LIMIT ? OFFSET ?`,...args,size,(page-1)*size),
    previewRow(db,period),previewRow(db,UNASSIGNED),
  ]);
  return {items:rows.map(r=>{
    const issues=readJson(r.issues);
    return {...r,issues,exceptions:issues,eligible:0,paid_month:r.period===UNASSIGNED?null:r.period,order_kind:r.kind};
  }),page,size,total:count.count,categories:exceptionGroups,preview:info(month),unassigned:info(unassigned)};
}

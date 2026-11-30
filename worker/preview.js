import { AppError, dateMs, monthCheck } from "./crm.js";
import { all, applicableStaff, configuredPeople, ensurePresetStaff, one, readJson, round, run, staffRevision, staffRevisionSQL, statement, visibleAdjustment, visibleBatch } from "./finance.js";
import { orderScope } from "./order-scope.js";
import { batchList, collectCarryRefunds } from "./settlements.js";
import { UNASSIGNED, categories, checkRules, checkSources, ensureMonths, exceptionGroups, hasCurrentKitPolicy, lease, monthWindow, processMonth, queueKitPreviews, queueOrders, repriceStaff, scanMonth } from "./preview-store.js";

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
  const rows=await all(db,`SELECT a.* FROM adjustment a WHERE staff_id=? AND currency=? AND event_month<=?
    AND remaining_amount>0 AND ${visibleAdjustment} ORDER BY event_month,adjustment_id`,sid,currency,period);
  const known=new Set((await all(db,`SELECT refund_key FROM adjustment WHERE staff_id=? AND currency=? AND event_month<=?
    AND refund_key IS NOT NULL`,sid,currency,period)).map(r=>r.refund_key));
  const previous=await all(db,`SELECT j.value AS item FROM preview_month p,json_each(p.summary,'$.projected') j
    WHERE p.period<? AND json_extract(j.value,'$.staff_id')=? AND json_extract(j.value,'$.currency')=?
      AND EXISTS(SELECT 1 FROM batch b WHERE b.batch_id=json_extract(j.value,'$.source_batch_id') AND ${visibleBatch})`,period,sid,currency);
  const open=new Map([...previous.map(r=>readJson(r.item)),...projected
    .filter(r=>r.staff_id===sid&&r.currency===currency&&r.event_month<=period)]
    .filter(r=>!known.has(r.refund_key)).map(r=>[r.refund_key,r]));
  return [...rows.map(r=>({...r,...readJson(r.data)})),...open.values()]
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

function sameOffsets(a,b) {
  const keyed=values=>values.map(x=>[x.refund_key||x.adjustment_id,x.applied]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
  return a.payable_amount===b.payable_amount&&a.pending_offset===b.pending_offset
    &&JSON.stringify(keyed(a.adjustments||[]))===JSON.stringify(keyed(b.adjustments||[]));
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
  const prior=getSummary(existing)?.projected||[];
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
  await run(db,`UPDATE preview_month SET summary=?,version=version+1,phase='ready',refreshed_at=?,error=NULL,retry_at=0,staff_rev=?
    WHERE period=? AND NOT EXISTS(SELECT 1 FROM preview_queue WHERE period=?) AND (${staffRevisionSQL})=?`,
    JSON.stringify({rows,originals,eligible:stats.eligible,orders:stats.source,exceptions:issueCount.count,projected}),
    checkedAt,rev,period,period,rev);
  if (period!==UNASSIGNED&&JSON.stringify(prior)!==JSON.stringify(projected)) {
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
  const [row,settlement,months,offsets]=await Promise.all([
    previewRow(db,period),settlementPreview(db,new URLSearchParams({period}),rev),trend(db,period,rev),
    all(db,`SELECT currency,round(sum(remaining_amount),2) AS amount,count(*) AS count FROM adjustment a
      WHERE remaining_amount>0 AND ${visibleAdjustment} GROUP BY currency`),
  ]);
  const summary=currentSummary(row,rev);
  return {period,preview:refreshInfo(row,rev),checked_at:settlement.checked_at,source_error:settlement.source_error,
    accrued:{orders:summary?.orders??null,items:summary?.originals||[]},
    paid_orders:summary?.orders??null,
    eligible:{orders:summary?.eligible??null,items:summary?.originals||[]},
    open_exceptions:summary?.exceptions??null,batches:settlement.items,trend:months,
    pending_refund:{items:offsets,count:offsets.reduce((n,x)=>n+x.count,0)}};
}

export async function settlementPreview(db,q,revision) {
  const period=monthCheck(q.get("period"));
  const [month,formal,update,rev,kitCurrent]=await Promise.all([
    previewRow(db,period),batchList(db,new URLSearchParams({period})),lastCheck(db),revision??staffRevision(db),hasCurrentKitPolicy(db)]);
  const ready=refreshInfo(month,rev);
  if (!kitCurrent&&ready.phase==="ready") Object.assign(ready,{phase:"work",stale:true});
  const rows=currentSummary(month,rev)?.rows||[];
  const staffWithPreview=new Set(rows.map(r=>r.staff_id));
  const batches=new Map(formal.items.map(r=>[r.staff_id,r]));
  const display=formal.items.filter(b=>b.status!=="draft"||!staffWithPreview.has(b.staff_id)).map(b=>{
    const recent=rows.find(r=>r.staff_id===b.staff_id&&r.currency===b.currency);
    return {...b,preview_amount:recent?.payable_amount??null,
      differences:!!recent&&recent.payable_amount!==null&&recent.payable_amount!==b.payable_amount,
      can_confirm:false};
  });
  for (const row of rows) {
    const previous=batches.get(row.staff_id);
    if (previous&&previous.status!=="draft") continue;
    display.push({...row,preview_version:ready.version,can_confirm:ready.phase==="ready"&&!ready.error
      &&!update.source_error&&row.payable_amount!==null&&ready.version>0});
  }
  const items=display.filter(x=>(!q.get("staff_id")||q.get("staff_id")===x.staff_id)&&(!q.get("status")||q.get("status")===x.status))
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
      return {order_id:data.order_id,order_name:data.order_name,currency:data.currency,paid_at:data.paid_at,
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

async function verifyHeads(crm,db,period,staff,currency) {
  const records=await all(db,`SELECT i.order_id,json_extract(i.data,'$.source_updated_at') AS changed_at
    ${itemSource} AND i.staff_id=? AND i.eligible=1 AND json_extract(i.data,'$.settlement_currency')=?`,
    period,staff,currency);
  const ids=records.map(x=>x.order_id);
  if (!ids.length) throw new AppError("没有可确认的订单");
  const heads=new Map((await crm.related("order","_id",ids,{lookup:false,select:["_id","_updatedAt"]})).map(x=>[String(x._id),x]));
  const changed=records.filter(r=>{
    const latest=heads.get(r.order_id);
    return !latest||dateMs(latest._updatedAt)!==r.changed_at;
  }).map(r=>r.order_id);
  if (changed.length) {
    await queueOrders(db,changed);
    throw new AppError("CRM 订单已更新，请重新核对月结预览",409);
  }
}

export async function confirmPreview(crm,db,actor,body) {
  const period=monthCheck(body.period);
  const staff=typeof body.staff_id==="string"?body.staff_id:"";
  if (!staff||!Number.isInteger(body.version)||body.version<1) throw new AppError("预览版本无效");
  const result=await lease(db,async()=>{
    await queueKitPreviews(db);
    await checkRules(db);
    const rev=Number((await one(db,"SELECT value FROM preview_control WHERE id='rules'"))?.value||0);
    const checked=await checkSources(crm,db,{force:true});
    if (checked.error||checked.again||Date.now()-checked.checked_at>60000) {
      throw new AppError("CRM 变更检查尚未完成，请核对更新后的预览",409);
    }
    const month=await previewRow(db,period);
    if (!month||month.staff_rev!==await staffRevision(db)||month.phase!=="ready"||month.version!==body.version) {
      throw new AppError("月结预览已变化，请核对最新金额",409);
    }
    const snapshot=getSummary(month);
    const selected=snapshot.rows.find(r=>r.staff_id===staff);
    if (!selected||selected.payable_amount===null) throw new AppError("请先补齐这位销售的汇率或结算规则");
    await verifyHeads(crm,db,period,staff,selected.currency);
    const oldBatch=await one(db,"SELECT status FROM batch WHERE period=? AND staff_id=?",period,staff);
    if (oldBatch&&oldBatch.status!=="draft") throw new AppError("该销售已有正式批次，请查看原批次",409);
    const refreshedRefunds=await collectCarryRefunds(crm,db,period);
    const projected=await adjustments(db,period,staff,selected.currency,refreshedRefunds);
    const comparison=costPlan(selected.original_amount,projected);
    if (!sameOffsets(selected,comparison)) {
      await run(db,"UPDATE preview_month SET phase='work' WHERE period=?",period);
      throw new AppError("退款冲减金额已变化，请重新核对预览",409);
    }
    const id=crypto.randomUUID(), now=Date.now();
    const projectActions=projected.filter(r=>r.adjustment_id==null)
      .map(r=>statement(db,`INSERT OR IGNORE INTO adjustment(order_id,staff_id,event_month,currency,amount,remaining_amount,data,refund_key)
          SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM job WHERE id=?)`,
          r.order_id,r.staff_id,r.event_month,r.currency,r.amount,r.amount,JSON.stringify(r.data),r.refund_key,id));
    // Resolve generated refund IDs in the same transaction that saves the signed batch.
    const statementPlan=`SELECT coalesce(json_group_array(json(p.value)),'[]') FROM (
      SELECT json_set(e.value,'$.adjustment_id',coalesce(json_extract(e.value,'$.adjustment_id'),a.adjustment_id)) AS value
      FROM json_each(?) e LEFT JOIN adjustment a ON a.refund_key=json_extract(e.value,'$.refund_key')
    ) p`;
    const quotes=await all(db,`SELECT DISTINCT e.value AS quote FROM preview_item i,json_each(i.data,'$.exchange_snapshot') e
         WHERE i.period=? AND i.staff_id=? AND i.eligible=1`,period,staff);
    const fx=Object.fromEntries(quotes.map(r=>readJson(r.quote)).map(r=>[r.source+"-"+r.target,r]));
    const summary={...selected,confirmed_at:now,created_at:now,created_by:actor,preview_version:body.version,fx_snapshot:JSON.stringify(fx)};
    const provable=`EXISTS(SELECT 1 FROM preview_month WHERE period=? AND phase='ready' AND version=?)
      AND (SELECT coalesce(max(id),0) FROM audit WHERE action IN ('save','manual_create')
        OR (entity_type='settlement_batch' AND action='lock'))=?
      AND NOT EXISTS(SELECT 1 FROM batch WHERE period=? AND staff_id=? AND status!='draft')`;
    const commands=[
      statement(db,`INSERT INTO job(id,period,status,ids,actor,created_at,config) SELECT ?,?,'completed','[]',?,?,? WHERE ${provable}`,
        id,period,actor,now,JSON.stringify({rev,preview:body.version}),period,body.version,rev,period,staff),
      ...projectActions,
      statement(db,`INSERT INTO job_item(job_id,order_id,staff_id,eligible,data)
         SELECT ?,i.order_id,i.staff_id,1,i.data ${itemSource} AND i.staff_id=? AND i.eligible=1
          AND EXISTS(SELECT 1 FROM job WHERE id=?)`,id,period,staff,id),
      statement(db,`INSERT INTO batch(period,staff_id,status,job_id,currency,data)
         SELECT ?,?,'confirmed',?,?,json_set(?,'$.adjustments',json((${statementPlan}))) WHERE EXISTS(SELECT 1 FROM job WHERE id=?)
         ON CONFLICT(period,staff_id) DO UPDATE SET status='confirmed',job_id=excluded.job_id,currency=excluded.currency,data=excluded.data
         WHERE batch.status='draft'`,period,staff,id,selected.currency,JSON.stringify(summary),JSON.stringify(comparison.adjustments),id),
      statement(db,`INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at)
         SELECT 'settlement_batch',batch_id,'confirm',?,?,? FROM batch WHERE job_id=? AND status='confirmed'`,
        actor,JSON.stringify({status:"confirmed",preview_version:body.version}),now,id),
    ];
    const result=await db.batch(commands);
    if (!result.at(-2).meta.changes) throw new AppError("批次或规则刚发生变化，请重新核对",409);
    const saved=await one(db,"SELECT batch_id FROM batch WHERE job_id=?",id);
    return {ok:true,batch_id:saved.batch_id,status:"confirmed"};
  });
  if (result.busy) throw new AppError("后台正在检查最新数据，请稍后再确认",409);
  return result;
}

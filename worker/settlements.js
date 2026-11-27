import { AppError, condition, dateMs, monthCheck, monthFilter, reference, chunks, chinaDate } from "./crm.js";
import { all, audit, exchange, fxRows, hydrate, one, readJson, round, run, statement } from "./finance.js";

const pickBatch = row=>({...readJson(row.data),batch_id:row.batch_id,period:row.period,staff_id:row.staff_id,
  currency:row.currency,status:row.status,job_id:row.job_id});

function publicJob(row) {
  return {id:row.id,period:row.period,status:row.status,processed:row.cursor,total:readJson(row.ids).length,error:row.error,
    done:row.status==="completed"};
}

export async function batchList(db,q) {
  const where=[], args=[];
  for (const key of ["period","status","staff_id"]) if (q.get(key)) {where.push(key+"=?");args.push(q.get(key));}
  const rows=await all(db,"SELECT * FROM batch"+(where.length?" WHERE "+where.join(" AND "):"")+" ORDER BY period DESC, staff_id",...args);
  return {items:rows.map(pickBatch),total:rows.length};
}

export async function batchDetail(db,id) {
  const row=await one(db,"SELECT * FROM batch WHERE batch_id=?",id);
  if (!row) throw new AppError("结算批次不存在",404);
  const batch=pickBatch(row);
  const [items,logs,allocations]=await Promise.all([
    all(db,"SELECT data FROM job_item WHERE job_id=? AND staff_id=? AND eligible=1 ORDER BY order_id",row.job_id,row.staff_id),
    all(db,"SELECT *,actor AS operator,detail AS new_value FROM audit WHERE entity_type='settlement_batch' AND entity_id=? ORDER BY id",String(id)),
    all(db,"SELECT * FROM allocation WHERE batch_id=?",id)
  ]);
  const lines=items.map(x=>readJson(x.data)).filter(x=>x.settlement_amount!==undefined).map(item=>{
    const detail=readJson(item.detail);
    return {...item,line_kind:"original",amount:item.settlement_amount,currency:row.currency,signing_fee:item.signing_fee_due,
      detail:JSON.stringify({...detail,source_currency:item.currency,signing_fee_currency:item.signing_fee_currency,
        order_kind:item.order_kind,kit_type:item.kit_type,product_amount:item.settlement_product,
        pre_refund_commission_usd:item.pre_refund_commission_usd,refund_before_usd:item.refund_before_usd})};
  });
  for (const a of batch.adjustments||[]) lines.push({
    line_kind:"refund:"+a.adjustment_id,order_id:a.order_id,order_name:a.order_name,currency:row.currency,
    amount:-a.applied,detail:JSON.stringify({reason:a.reason,adjustment_id:a.adjustment_id}),source_batch_id:a.source_batch_id
  });
  return {batch,lines,audit:logs,allocations};
}

export async function overview(crm,db,period) {
  monthCheck(period);
  const [created,paid,batches,latest,adjustments]=await Promise.all([
    crm.query("order",{select:["_id"],size:1,count:true,conditions:monthFilter("created_time",period)}),
    crm.query("order",{select:["_id"],size:1,count:true,conditions:monthFilter("paid_at",period)}),
    batchList(db,new URLSearchParams({period})),
    one(db,"SELECT id FROM job WHERE period=? AND status='completed' ORDER BY created_at DESC LIMIT 1",period),
    all(db,"SELECT currency,round(sum(remaining_amount),2) AS amount,count(*) AS count FROM adjustment WHERE remaining_amount>0 GROUP BY currency"),
  ]);
  const items=latest?await all(db,`SELECT json_extract(data,'$.currency') AS currency,
    count(*) AS orders,round(sum(json_extract(data,'$.commission_usd')),2) AS amount
    FROM job_item WHERE job_id=? AND eligible=1 GROUP BY json_extract(data,'$.currency')`,latest.id):[];
  const exceptions=latest?await all(db,`SELECT data FROM job_item WHERE job_id=? AND json_array_length(data,'$.exceptions')>0 LIMIT 8`,latest.id):[];
  const trend=await all(db,`SELECT b.period,sum(json_extract(j.data,'$.commission_usd')) AS commission_usd
      FROM batch b JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id AND j.eligible=1
      WHERE json_extract(j.data,'$.currency')='USD' GROUP BY b.period ORDER BY b.period DESC LIMIT 8`);
  return {period,accrued:{orders:created.total,items:[]},paid_orders:paid.total,
    eligible:{orders:latest?items.reduce((n,x)=>n+x.orders,0):null,items},
    open_exceptions:latest?(await one(db,"SELECT count(*) AS n FROM job_item WHERE job_id=? AND json_array_length(data,'$.exceptions')>0",latest.id)).n:null,
    pending_refund:{items:adjustments,count:adjustments.reduce((n,r)=>n+r.count,0)},batches:batches.items,trend:trend.reverse(),
    exceptions:exceptions.map(r=>readJson(r.data))};
}

export async function startJob(crm,db,actor,period) {
  monthCheck(period);
  const current=await one(db,"SELECT * FROM job WHERE period=? AND status IN ('pending','running')",period);
  if (current) return publicJob(current);
  const [headers,reviews,fx,rev]=await Promise.all([
    crm.all("order",{select:["_id"],conditions:monthFilter("paid_at",period),
      orderBy:[{field:"paid_at",direction:"asc"},{field:"_id",direction:"asc"}]}),
    all(db,`SELECT json_extract(data,'$.order_id') AS order_id FROM rule WHERE kind='review'
      AND json_extract(data,'$.decision')='approved' AND json_extract(data,'$.review_type')='missing_paid_at'
      AND substr(json_extract(data,'$.resolution'),1,7)=?`,period),
    fxRows(db,period),one(db,"SELECT coalesce(max(id),0) AS rev FROM audit WHERE action='save'"),
  ]);
  const ids=[...new Set([...headers.map(x=>reference(x._id)),...reviews.map(x=>x.order_id)].filter(Boolean))];
  const id=crypto.randomUUID();
  await run(db,"INSERT OR IGNORE INTO job(id,period,status,ids,actor,created_at,config) VALUES (?,?,'pending',?,?,?,?)",
    id,period,JSON.stringify(ids),actor,Date.now(),JSON.stringify({quotes:fx,rev:rev.rev}));
  const job=await one(db,"SELECT * FROM job WHERE period=? AND status IN ('pending','running')",period);
  if (!job) throw new AppError("月结任务正在更新，请重试",409);
  return publicJob(job);
}

function convertEntry(entry,target,quotes) {
  const product=exchange(quotes,entry.currency,target,entry.commission_usd);
  const fee=exchange(quotes,entry.signing_fee_currency||target,target,entry.signing_fee_due);
  return {...entry,settlement_product:product.amount,settlement_amount:round(product.amount+fee.amount),
    exchange_snapshot:[product.quote,fee.quote].filter(Boolean)};
}

async function activeRefunds(db,period,sid,currency) {
  return (await all(db,`SELECT * FROM adjustment WHERE event_month<=? AND staff_id=? AND remaining_amount>0
    AND currency=? ORDER BY event_month,adjustment_id`,period,sid,currency)).map(r=>({...r,...readJson(r.data)}));
}

async function carryRefunds(crm,db,period) {
  const monthRows=await crm.all("refund_details",{conditions:monthFilter("_createdAt",period,"refund_details")});
  if (!monthRows.length) return;
  const docIds=monthRows.map(r=>reference(r.lookup_1e244ada11f));
  const notes=new Map((await crm.related("credit_note","_id",docIds,{lookup:false})).map(n=>[reference(n._id),n]));
  const orders=[...new Set(monthRows.map(r=>reference(r.order_no)).filter(Boolean))];
  for (const group of chunks(orders,40)) {
    const originals=await all(db,`SELECT b.batch_id,b.currency,b.data AS batch,j.data AS record,j.staff_id,j.order_id FROM batch b
      JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id WHERE b.status IN ('confirmed','locked','paid')
      AND j.eligible=1 AND j.order_id IN (${group.map(()=>"?").join(",")})`,...group);
    const sums=new Map();
    for (const refund of monthRows.filter(r=>group.includes(reference(r.order_no)))) {
      const order_id=reference(refund.order_no);
      const note=notes.get(reference(refund.lookup_1e244ada11f));
      if (note&&!["active","option_active"].includes(note.status||"active")) continue;
      const at=dateMs(note?._createdAt)||dateMs(refund._createdAt);
      const candidates=originals.filter(r=>r.order_id===order_id).map(row=>({
        ...row,items:readJson(readJson(row.record).detail).line_details.filter(x=>x.sku===refund.sku),
      }));
      const qty=candidates.reduce((s,r)=>s+r.items.reduce((n,x)=>n+(x.qty||0),0),0);
      const refunded=Math.min(qty,Number(refund.qty)||0);
      if (!(refunded>0)) continue;
      for (const row of candidates) {
        const batch=readJson(row.batch), original=readJson(row.record);
        const clock=batch.locked_at||batch.confirmed_at;
        if (!(clock&&at>clock&&original.commission_usd>0)) continue;
        const deduction=row.items.reduce((n,x)=>n+x.net_usd,0)*refunded/qty*(original.rate||0);
        if (!(deduction>0)) continue;
        const key=(reference(note?._id)||reference(refund._id))+":"+order_id+":"+row.staff_id;
        const existing=sums.get(key);
        if (existing) {existing.refundValue+=deduction;continue;}
        sums.set(key,{order_id,staff_id:row.staff_id,currency:row.currency,event_month:chinaDate(at).slice(0,7),
          staff_name:original.staff_name,refundValue:deduction,original,source_batch_id:row.batch_id});
      }
    }
    for (const part of chunks([...sums],35)) {
      await db.batch(part.map(([key,r])=>{
        const amount=round(r.original.settlement_amount*Math.min(1,r.refundValue/r.original.commission_usd));
        const detail={staff_name:r.staff_name,source_batch_id:r.source_batch_id,adjustment_type:"refund",
          reason:"按原批次的结算金额及退款比例冲减",refund_key:key};
        return statement(db,`INSERT INTO adjustment(order_id,staff_id,event_month,currency,amount,remaining_amount,data,refund_key)
          SELECT ?,?,?,?,?,?,?,? WHERE ?>0 ON CONFLICT(refund_key) DO NOTHING`,r.order_id,r.staff_id,r.event_month,r.currency,
           amount,amount,JSON.stringify(detail),key,amount);
      }));
    }
  }
}

async function finish(crm,db,job,lease) {
  if (job.cursor!==readJson(job.ids).length) throw new AppError("还有订单未读取",409);
  const rev=(await one(db,"SELECT coalesce(max(id),0) AS rev FROM audit WHERE action='save'")).rev;
  if (rev!==readJson(job.config).rev) throw new AppError("结算规则已变更，请重新开始生成草稿");
  await carryRefunds(crm,db,job.period);
  const groups=await all(db,`SELECT i.staff_id,count(*) AS orders,sum(json_extract(i.data,'$.settlement_amount')) AS amount,
    json_extract(max(i.data),'$.settlement_currency') AS currency,json_extract(max(i.data),'$.staff_name') AS staff_name,
    count(DISTINCT json_extract(i.data,'$.settlement_currency')) AS currency_count
    FROM job_item i WHERE i.job_id=? AND i.eligible=1 GROUP BY i.staff_id`,job.id);
  const current=await all(db,"SELECT * FROM batch WHERE period=?",job.period);
  const byStaff=new Map(groups.map(r=>[r.staff_id,r]));
  for (const row of current) {
    if (row.status==="draft"&&!byStaff.has(row.staff_id)) continue;
    if (row.status!=="draft") byStaff.delete(row.staff_id);
  }
  const updates=[statement(db,`DELETE FROM batch WHERE status='draft' AND period=?
    AND EXISTS(SELECT 1 FROM job WHERE id=? AND lease=?)`,job.period,job.id,lease)];
  for (const row of byStaff.values()) {
    if (row.currency_count!==1) throw new AppError(`${row.staff_name} 在本期存在多个结算币种，请核对人员规则`);
    const totals=round(row.amount||0);
    const amounts=await activeRefunds(db,job.period,row.staff_id,row.currency);
    const rates=await all(db,`SELECT DISTINCT e.value AS quote FROM job_item i,json_each(i.data,'$.exchange_snapshot') e
       WHERE i.job_id=? AND i.staff_id=? AND i.eligible=1`,job.id,row.staff_id);
    const fx=Object.fromEntries(rates.map(q=>readJson(q.quote)).map(q=>[q.source+"-"+q.target,q]));
    let available=totals;
    const plan=amounts.flatMap(a=>{
      const applied=round(Math.min(available,a.remaining_amount));
      available=round(available-applied);
      return applied>0?[{...a,applied,order_name:"退款冲减 · "+a.order_id}]:[];
    });
    const summary={staff_name:row.staff_name,order_count:row.orders,original_amount:totals,adjustment_amount:-round(totals-available),
      payable_amount:available,pending_offset:round(amounts.reduce((n,a)=>n+a.remaining_amount,0)-(totals-available)),
      fx_snapshot:JSON.stringify(fx),adjustments:plan,created_at:Date.now(),created_by:job.actor};
    updates.push(statement(db,`INSERT OR IGNORE INTO batch(period,staff_id,status,job_id,currency,data)
      SELECT ?,?,'draft',?,?,? WHERE EXISTS(SELECT 1 FROM job WHERE id=? AND lease=?)`,
      job.period,row.staff_id,job.id,row.currency,JSON.stringify(summary),job.id,lease));
  }
  updates.push(statement(db,"UPDATE job SET status='completed',lease=NULL,lease_until=0 WHERE id=? AND lease=?",job.id,lease),
    audit(db,job.actor,"settlement_job",job.id,"generate",{period:job.period,batch_count:byStaff.size}));
  await db.batch(updates);
  return {...publicJob({...job,status:"completed"}),batch_count:byStaff.size};
}

export async function stepJob(crm,db,id) {
  const job=await one(db,"SELECT * FROM job WHERE id=?",id);
  if (!job) throw new AppError("月结任务不存在",404);
  if (job.status==="completed") return publicJob(job);
  if (job.status==="failed") throw new AppError(job.error||"请重新生成草稿");
  const lease=crypto.randomUUID(), now=Date.now();
  const held=await run(db,`UPDATE job SET lease=?,lease_until=?,status='running' WHERE id=? AND cursor=?
    AND lease_until<? AND status IN ('pending','running')`,lease,now+100000,id,job.cursor,now);
  if (!held.meta.changes) return {...publicJob(job),busy:true};
  try {
    const ids=readJson(job.ids);
    if (job.cursor===ids.length) return await finish(crm,db,job,lease);
    const next=ids.slice(job.cursor,job.cursor+16);
    const headers=await crm.related("order","_id",next,{lookup:false});
    const rows=(await hydrate(crm,db,headers)).flatMap(result=>result.commissions);
    const quotes=new Map(readJson(job.config).quotes.map(q=>[q.currency,q]));
    const committed=await all(db,`SELECT j.order_id, j.staff_id FROM batch b JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id
      WHERE b.status!='draft' AND j.eligible=1 AND j.order_id IN (${next.map(()=>"?").join(",")})`,...next);
    const occupied=new Set(committed.map(x=>x.order_id+":"+x.staff_id));
    const items=rows.map(r=>{
      const eligible=Number(r.eligible&&r.paid_month===job.period&&!occupied.has(r.order_id+":"+r.staff_id));
      return {...(eligible?convertEntry(r,r.settlement_currency,quotes):r),eligible};
    });
    const actions=items.map(r=>statement(db,`INSERT OR REPLACE INTO job_item(job_id,order_id,staff_id,eligible,data)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM job WHERE id=? AND lease=?)`,id,r.order_id,r.staff_id,r.eligible,JSON.stringify(r),id,lease));
    actions.push(statement(db,"UPDATE job SET cursor=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?",job.cursor+next.length,id,lease));
    await db.batch(actions);
    return publicJob({...job,cursor:job.cursor+next.length,status:"running"});
  }catch(error){
    const status=error instanceof AppError && error.status===502?"running":"failed";
    const message=error instanceof AppError ? error.message : "月结处理失败，请重试";
    await run(db,"UPDATE job SET status=?,error=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?",status,message,id,lease);
    throw error;
  }
}

export async function batchAction(crm,db,actor,id,body) {
  const transition={confirm:["draft","confirmed","confirmed_at"],lock:["confirmed","locked","locked_at"],pay:["locked","paid","paid_at"]}[body.action];
  if (!transition) throw new AppError("不支持的结算动作");
  const [expected,target,dateKey]=transition;
  const paymentRef=typeof body.payment_ref==="string"?body.payment_ref.trim().slice(0,200):"";
  if (target==="paid"&&!paymentRef) throw new AppError("必须填写支付编号");
  const row=await one(db,"SELECT * FROM batch WHERE batch_id=?",id);
  if (!row) throw new AppError("结算批次不存在",404);
  if (row.status!==expected) throw new AppError("当前状态不能执行此操作",409);
  const data=readJson(row.data);
  const change=crypto.randomUUID();
  const ts=Date.now();
  const next={...data,[dateKey]:ts,change};
  if (paymentRef) next.payment_ref=paymentRef;
  if (target==="confirmed") {
    const job=await one(db,"SELECT config FROM job WHERE id=?",row.job_id);
    const changed=await one(db,`SELECT id FROM audit WHERE action='save' AND id>? LIMIT 1`,readJson(job.config).rev);
    if (changed) throw new AppError("规则或复核已更新，请重新生成草稿");
    const originals=await all(db,"SELECT data FROM job_item WHERE job_id=? AND staff_id=? AND eligible=1",row.job_id,row.staff_id);
    const records=originals.map(x=>readJson(x.data));
    const latest=await crm.related("order","_id",records.map(x=>x.order_id),{lookup:false,
      select:["_id","_updatedAt","order_type","financial_status_1","paid_at"]});
    const headers=new Map(latest.map(r=>[reference(r._id),r]));
    if (records.some(r=>{
      const head=headers.get(r.order_id);
      return !head || ["test_order","after_sales_order"].includes(head.order_type)
        || !["paid","refunded","partially_refunded"].includes((head.financial_status_1||"").trim().toLowerCase())
        || dateMs(head._updatedAt)!==r.source_updated_at || dateMs(head.paid_at)!==r.source_paid_at;
    })) throw new AppError("CRM 订单头已变化，请重新生成草稿后再确认");
  }
  const commands=[statement(db,"UPDATE batch SET status=?,data=? WHERE batch_id=? AND status=? AND data=?",
    target,JSON.stringify(next),id,expected,row.data)];
  if (target==="locked") for (const a of data.adjustments||[]) {
    commands.push(statement(db,`INSERT INTO allocation(batch_id,adjustment_id,amount,created_at)
       SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM batch WHERE batch_id=? AND json_extract(data,'$.change')=?)`,
      id,a.adjustment_id,a.applied,ts,id,change));
    commands.push(statement(db,`UPDATE adjustment SET remaining_amount=round(remaining_amount-?,2) WHERE adjustment_id=?
       AND EXISTS(SELECT 1 FROM batch WHERE batch_id=? AND json_extract(data,'$.change')=?)`,a.applied,a.adjustment_id,id,change));
  }
  commands.push(statement(db,`INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at)
    SELECT 'settlement_batch',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM batch WHERE batch_id=? AND json_extract(data,'$.change')=?)`,
    String(id),body.action,actor,JSON.stringify({status:target,payment_ref:paymentRef||undefined}),ts,id,change));
  let results;
  try {results=await db.batch(commands);}
  catch(error) {
    if (/CHECK|unique/gi.test(String(error))) throw new AppError("退款余额变化，请重新核对草稿",409);
    throw error;
  }
  if (!results[0].meta.changes) throw new AppError("批次状态已在其他窗口更新",409);
  return {ok:true,batch_id:id,status:target};
}

export async function listAdjustments(db) {
  const rows=await all(db,"SELECT * FROM adjustment ORDER BY adjustment_id DESC LIMIT 300");
  return {items:rows.map(r=>{const detail=readJson(r.data);return {...r,...detail,detail,status:r.remaining_amount>0?"open":"closed"};})};
}

export async function manualAdjustment(crm,db,actor,body) {
  const period=monthCheck(body.event_month);
  const amount=Number(body.amount);
  if (!(amount>0)||!Number.isFinite(amount)||!body.reason?.trim()) throw new AppError("请填写正数冲减金额及原因");
  const {items}=await crm.query("order",{conditions:[condition("order","_id",body.order_id)],size:1});
  const [order]=await hydrate(crm,db,items);
  const source=order?.commissions.find(r=>r.staff_id===body.staff_id)||(order?.commissions.length===1?order.commissions[0]:null);
  if (!source?.staff_id||!source?.settlement_currency) throw new AppError("请选择已配置结算币种的销售");
  const current=await one(db,`SELECT b.batch_id,b.currency FROM batch b JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id
     WHERE b.staff_id=? AND j.order_id=? AND j.eligible=1 AND b.status!='draft' ORDER BY b.period DESC LIMIT 1`,source.staff_id,body.order_id);
  const currency=current?.currency||source.settlement_currency;
  const detail={reason:body.reason.trim().slice(0,500),staff_name:source.staff_name,source_batch_id:current?.batch_id,
    adjustment_type:"manual"};
  await db.batch([statement(db,`INSERT INTO adjustment(order_id,staff_id,event_month,currency,amount,remaining_amount,data)
    VALUES (?,?,?,?,?,?,?)`,body.order_id,source.staff_id,period,currency,round(amount),round(amount),JSON.stringify(detail)),
    audit(db,actor,"adjustment",body.order_id,"manual_create",detail)]);
  return {ok:true};
}

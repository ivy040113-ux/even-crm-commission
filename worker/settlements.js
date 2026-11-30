import { AppError, condition, dateMs, monthCheck, monthFilter, reference, chunks, chinaDate } from "./crm.js";
import { all, audit, hydrate, one, readJson, round, statement, visibleAdjustment, visibleBatch } from "./finance.js";
const pickBatch = row=>({...readJson(row.data),batch_id:row.batch_id,period:row.period,staff_id:row.staff_id,
  currency:row.currency,status:row.status,job_id:row.job_id});

export async function batchDetail(db,id) {
  const row=await one(db,`SELECT b.* FROM batch b WHERE b.batch_id=? AND ${visibleBatch}`,id);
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

export async function collectCarryRefunds(crm,db,period) {
  const monthRows=await crm.all("refund_details",{conditions:monthFilter("_createdAt",period,"refund_details")});
  if (!monthRows.length) return [];
  const docIds=monthRows.map(r=>reference(r.lookup_1e244ada11f));
  const notes=new Map((await crm.related("credit_note","_id",docIds,{lookup:false})).map(n=>[reference(n._id),n]));
  const orders=[...new Set(monthRows.map(r=>reference(r.order_no)).filter(Boolean))];
  const projected=[];
  for (const group of chunks(orders,40)) {
    const originals=await all(db,`SELECT b.batch_id,b.currency,b.data AS batch,j.data AS record,j.staff_id,j.order_id FROM batch b
      JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id WHERE b.status='paid'
      AND j.eligible=1 AND j.order_id IN (${group.map(()=>"?").join(",")}) AND ${visibleBatch}`,...group);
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
    for (const [key,r] of sums) {
      const amount=round(r.original.settlement_amount*Math.min(1,r.refundValue/r.original.commission_usd));
      if (!(amount>0)) continue;
      const detail={staff_name:r.staff_name,source_batch_id:r.source_batch_id,adjustment_type:"refund",order_date:r.original.order_date,
        reason:"按原批次的结算金额及退款比例冲减",refund_key:key};
      projected.push({order_id:r.order_id,staff_id:r.staff_id,event_month:r.event_month,currency:r.currency,
        amount,remaining_amount:amount,data:detail,...detail});
    }
  }
  return projected;
}

export async function listAdjustments(db) {
  const rows=await all(db,`SELECT a.* FROM adjustment a WHERE ${visibleAdjustment} ORDER BY adjustment_id DESC LIMIT 300`);
  return {items:rows.map(r=>{const detail=readJson(r.data);return {...r,...detail,detail,status:r.remaining_amount>0?"open":"closed"};})};
}

export async function manualAdjustment(crm,db,actor,body) {
  const period=monthCheck(body.event_month);
  const amount=Number(body.amount);
  if (!(amount>0)||!Number.isFinite(amount)||!body.reason?.trim()) throw new AppError("请填写正数冲减金额及原因");
  const {items}=await crm.query("order",{conditions:[condition("order","_id",body.order_id)],size:1});
  const [order]=await hydrate(crm,db,items);
  const visible=order?.commissions.filter(r=>r.rule_id)||[];
  const source=visible.find(r=>r.staff_id===body.staff_id)||(visible.length===1&&!body.staff_id?visible[0]:null);
  if (!source?.staff_id||!source?.settlement_currency) throw new AppError("请选择已配置结算币种的销售");
  const current=await one(db,`SELECT b.batch_id,b.currency FROM batch b JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id
     WHERE b.staff_id=? AND j.order_id=? AND j.eligible=1 AND b.status!='draft' ORDER BY b.period DESC LIMIT 1`,source.staff_id,body.order_id);
  const currency=current?.currency||source.settlement_currency;
  const detail={reason:body.reason.trim().slice(0,500),staff_name:source.staff_name,source_batch_id:current?.batch_id,
    order_date:source.order_date,
    adjustment_type:"manual"};
  await db.batch([statement(db,`INSERT INTO adjustment(order_id,staff_id,event_month,currency,amount,remaining_amount,data)
    VALUES (?,?,?,?,?,?,?)`,body.order_id,source.staff_id,period,currency,round(amount),round(amount),JSON.stringify(detail)),
    audit(db,actor,"adjustment",body.order_id,"manual_create",{...detail,event_month:period})]);
  return {ok:true};
}

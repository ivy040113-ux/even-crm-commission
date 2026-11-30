import { AppError, chinaDate, chunks, condition, dateMs, monthFilter, reference, references, relativeMonth } from "./crm.js";
import { all, applyStaffCommission, exchange, fxRows, hydrate, one, orderIndex, readJson, run, staffCommissionRules, STAFF_RULE_POLICY, statement } from "./finance.js";
import { orderScopeFilters } from "./order-scope.js";
import { KIT_POLICY } from "./starter-kit.js";
import { saveConvertedSettlementLedger, saveSettlementLedger } from "./ledger.js";

export const UNASSIGNED = "unassigned";
const pageSize = 100;
const checkEvery = 60000;
const updateFields = {
  order:["_id","_updatedAt","customer","paid_at","financial_status_1","order_type","created_time"],
  order_details:["_id","_updatedAt","order"],
  order_details_discount:["_id","_updatedAt"],
  customer:["_id","_updatedAt"],
  after_sales_order:["_id","_updatedAt","order"],
  refund_details:["_id","_updatedAt","_createdAt","order_no"],
  credit_note:["_id","_updatedAt","_createdAt","order_no"],
  sales_staff:["_id","_updatedAt"],
  currency:["_id","_updatedAt"],
};

export const exceptionGroups = [
  {id:"order",label:"订单与商品"},
  {id:"rules",label:"人员与结算规则"},
  {id:"payments",label:"回款待核对"},
  {id:"refunds",label:"退款与调整"},
];

export const categories = {
  kit_review:"order",kit_scope_review:"order",unknown_sku:"order",missing_customer:"order",missing_line_amount:"order",discount_missing:"order",
  missing_currency:"rules",missing_staff:"rules",missing_rate:"rules",missing_order_date:"rules",missing_fx:"rules",mixed_settlement_currency:"rules",
  missing_paid_at:"payments",refund_unallocated:"refunds",
};

export const monthWindow = period=>Array.from({length:12},(_,i)=>relativeMonth(period,-i));
const hasDate = value=>Boolean(dateMs(value));
const paid = value=>["paid","refunded","partially_refunded"].includes(String(value||"").trim().toLowerCase());
const excluded = value=>["test_order","after_sales_order"].includes(value);
const placeholdersFor = rows=>JSON.stringify(rows);
const readControl = (db,id)=>one(db,"SELECT value FROM preview_control WHERE id=?",id);
export async function hasCurrentKitPolicy(db) {
  const row=await readControl(db,"starter_kit_policy");
  return row?.value===JSON.stringify(KIT_POLICY);
}
const legacyRefund = `json_type(x.data,'$.refund_bases') IS NULL AND (
  json_array_length(x.data,'$.refund_items')>0 OR json_extract(x.data,'$.refund_before_usd')>0
  OR EXISTS(SELECT 1 FROM preview_link l WHERE l.period=x.period AND l.order_id=x.order_id AND l.kind='refund_details'))`;

async function saveControl(db,id,value) {
  await run(db,"INSERT OR REPLACE INTO preview_control(id,value) VALUES(?,?)",id,JSON.stringify(value));
}

export async function lease(db,work) {
  const token=crypto.randomUUID(), at=Date.now();
  const held=await run(db,`INSERT INTO preview_lease(id,token,until_at) VALUES('refresh',?,?)
    ON CONFLICT(id) DO UPDATE SET token=excluded.token,until_at=excluded.until_at WHERE until_at<=?`,
    token,at+120000,at);
  if (!held.meta.changes) return {busy:true,again:true};
  try {return await work();}
  finally {await run(db,"DELETE FROM preview_lease WHERE id='refresh' AND token=?",token);}
}

export async function ensureMonths(db,period) {
  await run(db,`INSERT OR IGNORE INTO preview_month(period)
    SELECT value FROM json_each(?)`,JSON.stringify([...monthWindow(period),UNASSIGNED]));
}

async function queue(db, entries) {
  if (!entries.length) return;
  const data=JSON.stringify(entries);
  await db.batch([
    statement(db,`INSERT OR IGNORE INTO preview_queue(period,order_id) SELECT
      json_extract(e.value,'$.period'),json_extract(e.value,'$.id') FROM json_each(?) e
      JOIN preview_month m ON m.period=json_extract(e.value,'$.period')`,data),
    statement(db,`UPDATE preview_month SET phase='work',error=NULL,retry_at=0
      WHERE phase='ready' AND period IN(SELECT json_extract(value,'$.period') FROM json_each(?))`,data),
  ]);
}

async function queuePredicate(db, where="", bindings=[]) {
  await db.batch([
    statement(db,`INSERT OR IGNORE INTO preview_queue(period,order_id)
      SELECT p.period,p.order_id FROM preview_order p ${where}`,...bindings),
    statement(db,`UPDATE preview_month SET phase='work',error=NULL,retry_at=0 WHERE phase='ready'
      AND period IN (SELECT DISTINCT period FROM preview_queue)`),
  ]);
}

export async function queueOrders(db,ids) {
  if (!ids.length) return;
  const data=JSON.stringify(ids);
  await queuePredicate(db,"WHERE p.order_id IN (SELECT value FROM json_each(?))",[data]);
}

export async function queueKitPreviews(db) {
  if (await hasCurrentKitPolicy(db)) return;
  await queuePredicate(db,"WHERE p.kind='first' AND p.period NOT LIKE 'orders%'");
  await saveControl(db,"starter_kit_policy",KIT_POLICY);
}

export async function checkRules(db) {
  const calculationOnly="settlement-calculation-only";
  if (!await readControl(db,calculationOnly)) {
    const affected=await one(db,`SELECT EXISTS(SELECT 1 FROM adjustment)
      OR EXISTS(SELECT 1 FROM batch WHERE status='paid')
      OR EXISTS(SELECT 1 FROM preview_month p,json_each(p.summary,'$.rows') r
        WHERE json_array_length(p.summary,'$.projected')>0 OR json_array_length(r.value,'$.adjustments')>0) AS refunds`);
    if (affected.refunds) {
      await queuePredicate(db,`WHERE p.period NOT LIKE 'orders%' AND EXISTS(SELECT 1 FROM batch b
        JOIN job_item i ON i.job_id=b.job_id AND i.staff_id=b.staff_id
        WHERE b.status='paid' AND i.eligible=1 AND i.order_id=p.order_id)`);
      await run(db,`UPDATE preview_month SET phase='work' WHERE phase='ready'
        AND period!='unassigned' AND period NOT LIKE 'orders%'`);
    } else {
      await run(db,`UPDATE preview_month SET summary=json_set(summary,'$.calculation_only',json('true'))
        WHERE summary IS NOT NULL AND period NOT LIKE 'orders%'`);
    }
    await saveControl(db,calculationOnly,true);
  }
  if (!await readControl(db,STAFF_RULE_POLICY)) {
    await queuePredicate(db,`WHERE p.period NOT LIKE 'orders%' AND EXISTS(SELECT 1 FROM preview_item x
      WHERE x.period=p.period AND x.order_id=p.order_id AND (${legacyRefund}))`);
    await run(db,`UPDATE preview_month SET staff_rev=-1,
      phase=CASE WHEN phase='ready' THEN 'work' ELSE phase END WHERE period NOT LIKE 'orders%'`);
    await saveControl(db,STAFF_RULE_POLICY,true);
  }
  const chainCatalogUpdate="sku_catalog:S200H1XXXX";
  if (!await readControl(db,chainCatalogUpdate)) {
    const issue="未归类 SKU：S200H1XXXX";
    await queuePredicate(db,`WHERE instr(p.issues,?)>0 AND EXISTS (SELECT 1 FROM json_each(p.issues) e
      WHERE json_extract(e.value,'$.code')='unknown_sku' AND json_extract(e.value,'$.message')=?)`,[issue,issue]);
    await saveControl(db,chainCatalogUpdate,true);
  }
  const last=await readControl(db,"rules");
  const before=last?readJson(last.value):0;
  const records=await all(db,`SELECT id,entity_type,entity_id,action,detail FROM audit
    WHERE id>? AND (action IN ('save','manual_create') OR (entity_type='settlement_batch' AND action='lock')) ORDER BY id`,before);
  if (!records.length) return;
  const rerun=[];
  for (const row of records) {
    const data=readJson(row.detail)||{};
    if (row.entity_type==="adjustment"||row.action==="lock") {
      const batch=row.action==="lock"?await one(db,"SELECT period FROM batch WHERE batch_id=?",row.entity_id):null;
      await run(db,"UPDATE preview_month SET phase='work' WHERE phase='ready' AND period>=? AND period!='unassigned' AND period NOT LIKE 'orders%'",
        data.event_month||batch?.period||"0000-01");
    } else if (row.entity_type==="fx") {
      await queuePredicate(db,"WHERE p.period=?",[data.period||row.entity_id.slice(0,7)]);
    } else if (row.entity_type==="review") {
      await queueOrders(db,[data.order_id]);
      if (data.review_type==="missing_paid_at"&&data.decision==="approved"&&data.resolution) {
        rerun.push({period:UNASSIGNED,id:data.order_id},{period:data.resolution.slice(0,7),id:data.order_id});
      }
    } else if (row.entity_type==="staff" && data.staff_id && !data.staff_id.startsWith("manual:")) {
      await queuePredicate(db,`WHERE p.period NOT LIKE 'orders%' AND EXISTS(SELECT 1 FROM preview_item x
        WHERE x.period=p.period AND x.order_id=p.order_id AND x.staff_id=? AND (${legacyRefund}))`,[data.staff_id]);
    } else if (["staff","sku"].includes(row.entity_type)) await queuePredicate(db);
  }
  await queue(db,rerun);
  await saveControl(db,"rules",records.at(-1).id);
}

async function queueOrderChanges(db,changed) {
  if (!changed.length) return;
  const ids=changed.map(r=>reference(r._id));
  const customers=[...new Set(changed.map(r=>reference(r.customer)).filter(Boolean))];
  const tracked=await all(db,"SELECT period FROM preview_month");
  const scopes=new Set(tracked.map(r=>r.period));
  const previous=await all(db,`SELECT order_id,customer_id FROM preview_order
    WHERE order_id IN(SELECT value FROM json_each(?))`,JSON.stringify(ids));
  const byCustomer=new Set([...customers,...previous.map(r=>r.customer_id)].filter(Boolean));
  const cached=await all(db,`SELECT id,first_id,first_date FROM preview_customer
    WHERE id IN(SELECT value FROM json_each(?))`,JSON.stringify([...byCustomer]));
  const firstIds=new Map(cached.map(r=>[r.id,r]));
  const possible=changed.filter(r=>{
    const c=firstIds.get(reference(r.customer));
    if (!c || !c.first_id || c.first_id===reference(r._id)) return true;
    const at=dateMs(r.created_time);
    return at==null || c.first_date==null || at<c.first_date || (at===c.first_date&&reference(r._id)<c.first_id);
  }).map(r=>reference(r.customer)).filter(Boolean);
  const changedCustomers=[...new Set([...possible,...previous
    .filter(r=>!changed.some(next=>reference(next._id)===r.order_id&&reference(next.customer)===r.customer_id))
    .map(r=>r.customer_id)].filter(Boolean))];
  if (changedCustomers.length) {
    await run(db,"DELETE FROM preview_customer WHERE id IN(SELECT value FROM json_each(?))",JSON.stringify(changedCustomers));
    await queuePredicate(db,"WHERE p.customer_id IN(SELECT value FROM json_each(?))",[JSON.stringify(changedCustomers)]);
  }
  const queued=[];
  for (const r of changed) {
    const id=reference(r._id);
    if (r.created_time&&scopes.has("orders:"+chinaDate(dateMs(r.created_time)).slice(0,7))) {
      queued.push({period:"orders:"+chinaDate(dateMs(r.created_time)).slice(0,7),id});
    }
    if (r.paid_at&&scopes.has("orders-paid:"+chinaDate(dateMs(r.paid_at)).slice(0,7))) {
      queued.push({period:"orders-paid:"+chinaDate(dateMs(r.paid_at)).slice(0,7),id});
    }
    for (const period of scopes) if (period.startsWith("orders-search:")) queued.push({period,id});
    if (!paid(r.financial_status_1)||excluded(r.order_type)) continue;
    const scope=hasDate(r.paid_at)?chinaDate(dateMs(r.paid_at)).slice(0,7):UNASSIGNED;
    if (scopes.has(scope)) queued.push({period:scope,id:reference(r._id)});
  }
  await queueOrders(db,ids);
  await queue(db,queued);
}

async function sourceChanges(db,kind,rows) {
  if (!rows.length) return;
  if (kind==="order") {await queueOrderChanges(db,rows);return;}
  if (kind==="sales_staff"||kind==="currency") {await queuePredicate(db);return;}
  const ids=rows.map(r=>reference(r._id)).filter(Boolean);
  if (kind==="customer") {
    await queuePredicate(db,`WHERE p.kind='first' AND p.period NOT LIKE 'orders%'
      AND p.customer_id IN (SELECT value FROM json_each(?))`,[JSON.stringify(ids)]);
    return;
  }
  const linked=await all(db,`SELECT period,order_id AS id FROM preview_link WHERE kind=?
     AND source_id IN(SELECT value FROM json_each(?))`,kind,JSON.stringify(ids));
  const changedOrderIds=rows.flatMap(r=>references(r.order||r.order_no));
  await queue(db,linked);
  await queueOrders(db,changedOrderIds);
  if (kind==="credit_note"||kind==="refund_details") {
    const months=rows.map(r=>dateMs(r._createdAt)).filter(Boolean).map(t=>chinaDate(t).slice(0,7)).sort();
    if (months.length) await run(db,"UPDATE preview_month SET phase='work' WHERE phase='ready' AND period>=? AND period!='unassigned' AND period NOT LIKE 'orders%'",months[0]);
  }
}

export async function checkSources(crm,db,{force=false}={}) {
  const now=Date.now(), until=now-1000;
  const objects=Object.keys(updateFields);
  await run(db,`INSERT OR IGNORE INTO preview_feed(kind,through_at)
    SELECT value,? FROM json_each(?)`,now-120000,JSON.stringify(objects));
  const streams=await all(db,"SELECT * FROM preview_feed ORDER BY kind");
  const candidates=streams.filter(row=>row.retry_at<=now&&(force||row.range_end||now-row.through_at>=checkEvery));
  if (!candidates.length) return {again:false,error:null,checked_at:Math.min(...streams.map(r=>r.through_at))};
  let again=false,error=null;
  // Each stream reads at most one page per turn. The durable watermark advances only after the last page.
  const results=await Promise.allSettled(candidates.map(row=>{
    const end=row.range_end||until;
    if (end<=row.through_at) return {row,skip:true};
    return crm.query(row.kind,{select:updateFields[row.kind],size:pageSize,count:true,offset:row.offset,
      conditions:[condition(row.kind,"_updatedAt",row.through_at-1,"greaterThan"),condition(row.kind,"_updatedAt",end,"lessThan")],
      orderBy:[{field:"_updatedAt",direction:"asc"},{field:"_id",direction:"asc"}]}).then(data=>({row,end,data}));
  }));
  for (const [i,result] of results.entries()) {
    if (result.status==="rejected") {
      const row=candidates[i];
      error="暂未完成 CRM 变更检查";
      await run(db,"UPDATE preview_feed SET retry_at=? WHERE kind=?",now+checkEvery,row.kind);
      continue;
    }
    const {row,end,data,skip}=result.value;
    if (skip) continue;
    await sourceChanges(db,row.kind,data.items);
    const offset=row.offset+data.items.length;
    const more=data.items.length===pageSize&&(data.total==null||offset<data.total);
    if (more) {
      again=true;
      await run(db,"UPDATE preview_feed SET range_end=?,offset=?,retry_at=0 WHERE kind=?",end,offset,row.kind);
    } else await run(db,"UPDATE preview_feed SET through_at=?,range_end=NULL,offset=0,retry_at=0 WHERE kind=?",end,row.kind);
  }
  const checked=(await one(db,"SELECT min(through_at) AS value FROM preview_feed")).value;
  return {again,error,checked_at:checked};
}

export async function scanMonth(crm,db,initial,browse) {
  const period=initial.period;
  let state=initial;
  for (let page=0;page<3;page++) {
    // CRM cannot filter missing paid_at or this payment status field. During
    // initialization only, scan the minimal headers and keep the missing dates.
    const filter=browse?orderScopeFilters(browse):period===UNASSIGNED?{conditions:[],expression:""}:
      {conditions:monthFilter("paid_at",period),expression:"(1 AND 2)"};
    const filters=filter.conditions;
    let expression=filter.expression;
    if (state.scan_key) {
      filters.push(condition("order","_id",state.scan_key,"greaterThan"));
      expression=expression?`${expression} AND ${filters.length}`:"1";
    }
    const result=await crm.query("order",{select:period===UNASSIGNED?["_id","paid_at","order_type","financial_status_1"]:["_id"],
      size:pageSize,count:state.expected==null,conditions:filters,expression,orderBy:[{field:"_id",direction:"asc"}]});
    const valid=period===UNASSIGNED?result.items.filter(r=>paid(r.financial_status_1)&&!hasDate(r.paid_at)&&!excluded(r.order_type)):result.items;
    const last=reference(result.items.at(-1)?._id);
    if (last===state.scan_key&&result.items.length) throw new AppError("CRM 分页游标未推进",502);
    const expected=state.expected??result.total??null;
    const scanned=state.scanned+result.items.length;
    let phase="scan";
    if (result.items.length<pageSize || (expected!=null&&scanned>=expected)) {
      phase="work";
    }
    const added=valid.map(r=>reference(r._id)).filter(Boolean);
    if (phase==="work"&&period!==UNASSIGNED&&!browse) {
      const reviews=await all(db,`SELECT json_extract(data,'$.order_id') AS id FROM rule
       WHERE kind='review' AND json_extract(data,'$.review_type')='missing_paid_at'
       AND json_extract(data,'$.decision')='approved' AND substr(json_extract(data,'$.resolution'),1,7)=?`,period);
      added.push(...reviews.map(x=>x.id));
    }
    await db.batch([
      statement(db,`INSERT OR IGNORE INTO preview_queue(period,order_id) SELECT ?,value FROM json_each(?)`,period,JSON.stringify(added)),
      statement(db,`UPDATE preview_month SET phase=?,scan_key=?,scanned=?,expected=?,error=NULL,retry_at=0 WHERE period=?`,
        phase,last||state.scan_key,scanned,expected,period),
    ]);
    if (phase==="work") return;
    state={...state,scan_key:last,scanned,expected};
  }
}

function converted(row,quotes) {
  if (!row.eligible) return row;
  const target=row.settlement_currency;
  const missing=[];
  for (const [src,amount] of [[row.currency,row.commission_usd],[row.signing_fee_currency||target,row.signing_fee_due]]) {
    if (amount&&src!==target) {
      for (const c of [src,target]) if (c&&!quotes.has(c)&&!missing.includes(c)) missing.push(c);
    }
  }
  if (missing.length) return {...row,missing_fx:missing};
  const product=exchange(quotes,row.currency,target,row.commission_usd);
  const fee=exchange(quotes,row.signing_fee_currency||target,target,row.signing_fee_due);
  return {...row,settlement_product:product.amount,settlement_amount:Math.round((product.amount+fee.amount)*100)/100,
    exchange_snapshot:[product.quote,fee.quote].filter(Boolean)};
}

export async function repriceStaff(db,period) {
  const [rules,fx]=await Promise.all([staffCommissionRules(db),fxRows(db,period)]);
  if (!rules.size) return;
  const quotes=new Map(fx.map(q=>[q.currency,q]));
  const records=await all(db,`SELECT x.data FROM preview_item x WHERE x.period=?
    AND x.staff_id IN(SELECT value FROM json_each(?)) AND NOT coalesce((${legacyRefund}),0)`,
    period,JSON.stringify([...rules.keys()]));
  const updated=[];
  for (const {data} of records) {
    const {settlement_amount,settlement_product,exchange_snapshot,missing_fx,...entry}=readJson(data);
    const rule=rules.get(entry.staff_id);
    const row=converted(applyStaffCommission({...entry,staff_name:rule.staff_name},rule),quotes);
    if (JSON.stringify(row)!==data) updated.push(row);
  }
  for (const group of chunks(updated,350)) {
    await db.batch(chunks(group,25).map(part=>statement(db,`UPDATE preview_item AS i
      SET data=j.value,eligible=json_extract(j.value,'$.eligible')
      FROM json_each(?) j WHERE i.period=? AND i.order_id=json_extract(j.value,'$.order_id')
       AND i.staff_id=json_extract(j.value,'$.staff_id')`,JSON.stringify(part),period)));
  }
  await saveSettlementLedger(db,updated);
  await saveConvertedSettlementLedger(db,period,updated);
  await run(db,`INSERT OR IGNORE INTO order_commission_rule(order_id,staff_id,version_id,order_date,data,calculated_at)
    SELECT order_id,staff_id,json_extract(data,'$.commission_rule.version_id'),json_extract(data,'$.order_date'),
      json_extract(data,'$.commission_rule'),? FROM preview_item
    WHERE period=? AND json_type(data,'$.commission_rule')='object'`,Date.now(),period);
}

function derive(period,result,quotes) {
  const {order,commissions,links}=result;
  const matches=period===UNASSIGNED
    ?commissions.some(r=>r.payment_status==="review")
    :paid(order.financial_status)&&order.paid_at&&chinaDate(order.paid_at).slice(0,7)===period&&!excluded(order.order_type);
  if (!matches||!commissions.length) return null;
  const people=commissions.map(({kit_check,...entry})=>converted(entry,quotes));
  const issues=new Map();
  for (const row of people) {
    for (const e of row.exceptions||[]) {
      if (period===UNASSIGNED&&e.code!=="missing_paid_at") continue;
      const group=categories[e.code];
      // A known non-commissionable or zero-commission order is a normal result.
      if (!group) continue;
      issues.set(e.code+":"+e.message,{code:e.code,message:e.message,group,blocking:true});
    }
    if (row.missing_fx?.length && period!==UNASSIGNED) {
      const message="缺少月度汇率："+row.missing_fx.join("、");
      issues.set(message,{code:"missing_fx",message,group:"rules",blocking:true});
    }
  }
  return {
    order:{order_id:order.order_id,order_name:order.name,customer_id:order.customer_id,paid_at:order.paid_at,
      order_date:order.created_at,kind:commissions[0].order_kind,issues:[...issues.values()]},
    items:people.map(data=>({order_id:order.order_id,staff_id:data.staff_id,currency:data.currency,eligible:data.eligible,data})),
    links:Object.entries(links||{}).flatMap(([kind,ids])=>[...new Set(ids.filter(Boolean))]
      .map(source_id=>({kind,source_id,order_id:order.order_id}))),
  };
}

export async function processMonth(crm,db,period,browse) {
  const pending=await all(db,"SELECT order_id FROM preview_queue WHERE period=? ORDER BY order_id LIMIT 60",period);
  const planned=pending.map(r=>r.order_id);
  if (!planned.length) return false;
  const [raw,quotes]=await Promise.all([crm.related("order","_id",planned,{lookup:false}),browse?[]:fxRows(db,period)]);
  const byId=new Map(raw.map(r=>[reference(r._id),r]));
  const customerIds=[...new Set(raw.map(r=>reference(r.customer)).filter(Boolean))];
  const cached=new Set((await all(db,`SELECT id FROM preview_customer WHERE checked_at>=?
    AND id IN (SELECT value FROM json_each(?))`,Date.now()-8*3600000,JSON.stringify(customerIds))).map(r=>r.id));
  const misses=new Set(), ids=[], headers=[];
  for (const id of planned) {
    const header=byId.get(id);
    const customer=reference(header?.customer);
    if (customer&&!cached.has(customer)&&!misses.has(customer)) {
      if (misses.size>=16) break;
      misses.add(customer);
    }
    ids.push(id);
    if (header) headers.push(header);
  }
  const rate=new Map(quotes.map(q=>[q.currency,q]));
  const results=browse?await orderIndex(crm,db,headers.filter(r=>{
    if (browse.search) {
      const term=browse.search.toLowerCase();
      return r._id===browse.search||[r.name,r.email].some(x=>String(x||"").toLowerCase().includes(term));
    }
    const date=dateMs(browse.paid?r.paid_at:r.created_time);
    return date&&chinaDate(date).slice(0,7)===browse.month;
  })):(await hydrate(crm,db,headers,{preview:true})).map(r=>derive(period,r,rate)).filter(Boolean);
  const values=placeholdersFor(ids);
  const commands=[
    ...["preview_link","preview_item","preview_order"].map(table=>statement(db,`DELETE FROM ${table} WHERE period=? AND order_id IN (SELECT value FROM json_each(?))`,period,values)),
    statement(db,`INSERT INTO preview_order(period,order_id,order_name,customer_id,paid_at,order_date,kind,issues)
      SELECT ?,json_extract(value,'$.order_id'),json_extract(value,'$.order_name'),json_extract(value,'$.customer_id'),
      json_extract(value,'$.paid_at'),json_extract(value,'$.order_date'),json_extract(value,'$.kind'),json_extract(value,'$.issues')
      FROM json_each(?)`,period,JSON.stringify(results.map(r=>r.order))),
    statement(db,`INSERT INTO preview_item(period,order_id,staff_id,currency,eligible,data)
      SELECT ?,json_extract(value,'$.order_id'),json_extract(value,'$.staff_id'),json_extract(value,'$.currency'),
      json_extract(value,'$.eligible'),json_extract(value,'$.data')
      FROM json_each(?)`,period,JSON.stringify(results.flatMap(r=>r.items))),
    statement(db,`INSERT OR IGNORE INTO preview_link(kind,source_id,period,order_id)
      SELECT json_extract(value,'$.kind'),json_extract(value,'$.source_id'),?,json_extract(value,'$.order_id')
      FROM json_each(?)`,period,JSON.stringify(results.flatMap(r=>r.links))),
    statement(db,`DELETE FROM preview_queue WHERE period=? AND order_id IN(SELECT value FROM json_each(?))`,period,values),
  ];
  await saveConvertedSettlementLedger(db,period,results.flatMap(result=>result.items.map(item=>item.data)));
  await db.batch(commands);
  return true;
}

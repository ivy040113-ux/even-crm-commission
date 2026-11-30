import { AppError, condition, dateMs, monthCheck, monthFilter, number, reference } from "./crm.js";
import { all, classify, firstOrdersForPreview, isExcluded, readJson, round, ruleAtOrderDate, rules, saveOrderRuleSnapshots } from "./finance.js";
import { checkStarterKit, starterKitReviewApproved } from "./starter-kit.js";

const headers=["_id","ci_no","invoice_date","customer","order","type","currency","status","subtotal_amount"];
const goods=["_id","commercial_invoice","order_detail","fulfillment_line","quantity","unit_price","discount","amount"];
const ordering=[{field:"invoice_date",direction:"desc"},{field:"_id",direction:"desc"}];
const cancelled=new Set(["option_22aeac6ec92","cancelled","canceled"]);
const byId=rows=>new Map(rows.map(row=>[reference(row._id),row]));
const skuOf=row=>String(row?.lineitem_sku||"").trim();
const active=ci=>ci.type==="order"&&!cancelled.has(ci.status);

function storeSales(id) {
  const rule=condition("commercial_invoice","customer",{_id:id});
  const path=JSON.parse(rule.left.settings);
  path.fieldPath.push({objectApiName:"customer",fieldApiName:"sales_consultant"});
  rule.left.settings=JSON.stringify(path);
  return rule;
}

function shipmentLines(ci,items,originals,shipments,r,first) {
  const rows=items.map(item=>{
    const original=originals.get(reference(item.order_detail));
    const fulfillment=shipments.get(reference(item.fulfillment_line));
    const fulfillmentOwner=reference(fulfillment?.commercial_invoice);
    const shipped=number(fulfillment?.fulfilled_quantity);
    const sku=skuOf(original), product=classify(sku,r);
    const included=!first||!!(product&&(product.commissionable||(sku==="99990006"&&product.kit_role==="reserved_frame")));
    return {id:reference(item._id),sku,title:original?.lineitem_title,qty:number(item.quantity),amount:number(item.amount),
      price:number(item.unit_price),discount:number(item.discount),shipped_at:dateMs(fulfillment?.fulfilled_at),included,
      key:reference(item.fulfillment_line),linked:!!original&&reference(original.order)===reference(ci.order),known:!!product,
      shipmentConflict:!!(fulfillmentOwner&&fulfillmentOwner!==reference(ci._id))||shipped!==null&&number(item.quantity)>shipped};
  });
  const issues=[];
  if (!rows.length) issues.push("CI 缺少商品明细");
  if (rows.some(line=>!line.linked||!line.sku)) issues.push("商品明细缺原订单行或 SKU");
  if (rows.some(line=>!line.key||!(line.qty>0)||line.amount===null||line.amount<0)) issues.push("发货数量或折后金额待核对");
  if (rows.some(line=>line.shipmentConflict)) issues.push("发货行的归属或数量与 CI 不符");
  if (new Set(rows.map(line=>line.key).filter(Boolean)).size!==rows.filter(line=>line.key).length) issues.push("CI 有重复发货行");
  if (first&&rows.some(line=>!line.known&&line.sku)) issues.push("存在未归类 SKU");
  const subtotal=number(ci.subtotal_amount);
  if (rows.length&&(subtotal===null||Math.abs(rows.reduce((n,row)=>n+(row.amount??0),0)-subtotal)>.02)) {
    issues.push("CI 明细金额与商品小计不符");
  }
  const actual=rows.map(line=>line.shipped_at).filter(Boolean);
  return {rows,issues,shippedAt:actual.length?Math.max(...actual):null};
}

export async function listAccruals(crm,db,q) {
  const period=monthCheck(q.get("period")), size=12;
  const requested=Math.max(1,Math.min(10000,Number.parseInt(q.get("page"),10)||1));
  const r=await rules(crm,db), selected=q.get("staff_id");
  const sales=selected?(r.staffVersions.has(selected)?[selected]:[]):[...r.staffVersions.keys()];
  if (!sales.length) return {items:[],page:1,pages:0,size,total:0,period};
  const conditions=[...monthFilter("invoice_date",period,"commercial_invoice"),condition("commercial_invoice","type","order"),...sales.map(storeSales)];
  const expression="1 AND 2 AND 3 AND ("+sales.map((_,i)=>i+4).join(" OR ")+")";
  const fetchPage=page=>crm.query("commercial_invoice",{select:headers,orderBy:ordering,conditions,expression,
    count:true,size,offset:(page-1)*size});
  let {items:cis,total}=await fetchPage(requested);
  total=number(total);
  if (total===null) throw new AppError("CRM 暂未返回 CI 总数，请稍后刷新",502);
  const pages=Math.ceil(total/size),page=Math.max(1,Math.min(requested,pages));
  if (pages&&page!==requested) ({items:cis}=await fetchPage(page));
  if (!cis.length) return {items:[],page,pages,size,total,period};

  const orderIds=cis.map(ci=>reference(ci.order)),storeIds=cis.map(ci=>reference(ci.customer));
  const [orderRows,stores,items,orderLines,reviews]=await Promise.all([
    crm.related("order","_id",orderIds,{lookup:false}),
    crm.related("customer","_id",storeIds,{lookup:false,select:["_id","client_name","sales_consultant"]}),
    crm.related("commercial_invoice_item","commercial_invoice",cis.map(ci=>reference(ci._id)),{select:goods}),
    crm.related("order_details","order",orderIds,{select:["_id","order","lineitem_sku","lineitem_title","lineitem_quantity"]}),
    all(db,`SELECT data FROM rule WHERE kind='review' AND json_extract(data,'$.order_id') IN (SELECT value FROM json_each(?))`,JSON.stringify(orderIds)),
  ]);
  const sourceOrders=byId(orderRows), customerRows=byId(stores), originalLines=byId(orderLines);
  const customers=[...new Set(orderRows.map(row=>reference(row.customer)).filter(Boolean))];
  const [fulfillmentRows,firsts]=await Promise.all([
    crm.related("order_fulfillment_line","_id",items.map(row=>reference(row.fulfillment_line)),{lookup:false,
      select:["_id","fulfilled_at","fulfilled_quantity","commercial_invoice"]}),
    firstOrdersForPreview(crm,db,customers),
  ]);
  const shipments=byId(fulfillmentRows),firstByCustomer=new Map(customers.map((id,i)=>[id,firsts[i]]));
  const firstIds=orderRows.filter(row=>firstByCustomer.get(reference(row.customer))===reference(row._id)).map(row=>reference(row._id));
  const siblings=await crm.related("commercial_invoice","order",firstIds,{select:["_id","order","type","status","invoice_date"]});
  const firstCI=new Map();
  for (const ci of siblings.filter(active).sort((a,b)=>(dateMs(a.invoice_date)??Infinity)-(dateMs(b.invoice_date)??Infinity)
      ||reference(a._id).localeCompare(reference(b._id),"en",{numeric:true}))) {
    const orderId=reference(ci.order);
    if (!firstCI.has(orderId)) firstCI.set(orderId,reference(ci._id));
  }
  const reviewRows=reviews.map(x=>readJson(x.data));
  const result=[];
  for (const ci of cis) {
    const ciId=reference(ci._id), orderId=reference(ci.order), store=customerRows.get(reference(ci.customer));
    const staffId=reference(store?.sales_consultant), staff=r.staffVersions.get(staffId);
    if (!staff||selected&&staffId!==selected) continue;
    const order=sourceOrders.get(orderId),orderDate=dateMs(order?.created_time);
    const first=firstIds.includes(orderId),orderKind=order?(first?"first":"reorder"):null;
    const currency=String(ci.currency||"").trim().toUpperCase();
    const rule=ruleAtOrderDate(staff,orderDate);
    const rate=rule&&orderKind?rule[first?"starter_rate":"reorder_rate"]:null;
    const {rows,issues,shippedAt}=shipmentLines(ci,items.filter(item=>reference(item.commercial_invoice)===ciId),originalLines,shipments,r,first);
    if (!order||isExcluded(order)) issues.push("缺有效原订单");
    else if (!firstByCustomer.get(reference(order.customer))) issues.push("首包归属待核对");
    if (!active(ci)) issues.push("CI 已取消");
    if (!/^[A-Z]{3}$/.test(currency)) issues.push("CI 缺订单原币");
    if (rate===null||!orderDate) issues.push("费率版本待核对");
    if (first&&order) {
      const whole=orderLines.filter(line=>reference(line.order)===orderId).map(line=>({sku:skuOf(line),qty:number(line.lineitem_quantity)}));
      const check=checkStarterKit(order.customer_type,whole);
      const review=reviewRows.find(rev=>rev.order_id===orderId&&rev.review_type===check?.code);
      if (check?.code&&!starterKitReviewApproved(check,review)) issues.push("首包配置待复核");
      if (!firstCI.has(orderId)) issues.push("首张 CI 待核对");
    }
    const base=issues.length?null:round(rows.filter(line=>line.included).reduce((total,line)=>total+line.amount,0));
    const signing=base===null?null:first&&ciId===firstCI.get(orderId)?rule.signing_fee:0;
    result.push({ci_id:ciId,ci_no:ci.ci_no,invoice_at:dateMs(ci.invoice_date),shipped_at:shippedAt,
      store_name:store.client_name,staff_id:staffId,staff_name:staff.staff_name,order_id:orderId,order_name:order?.name,order_date:orderDate,
      order_kind:orderKind,currency,rate,base,commission:base===null?null:round(base*rate),signing_fee:signing,
      signing_currency:rule?.signing_fee_currency,commission_rule:base===null?null:rule,
      issues,lines:rows.map(({key,linked,known,shipmentConflict,...line})=>line)});
  }
  await saveOrderRuleSnapshots(db,result);
  return {items:result,page,pages,size,total,period};
}

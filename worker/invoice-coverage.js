import { AppError, condition, currentMonth, mapLimited, reference, references } from "./crm.js";
import { all, applicableStaff, getOrder, orderInvoices } from "./finance.js";

const orderFields=["_id","name","customer","customer_type","invoice_issued","financial_status_1"];
const piFields=["_id","pi_no","order","customer","after_sales_order"];
const ciFields=["_id","ci_no","order","customer","payment_invoice","lookup_e44665bb2bb"];
const latest=[{field:"_createdAt",direction:"desc"}];
const related=(records,id,field="order")=>records.filter(row=>references(row[field]).includes(id));
const pii=(crm,field,ids,select=piFields)=>ids.length?crm.all("payment_invoice",{select,conditions:[
  condition("payment_invoice",field,ids.map(_id=>({_id})),"hasAnyOf"),
]}):[];
const lookup=(crm,object,field,ids,select,raw=false)=>crm.related(object,field,ids,{lookup:!raw,select});
const code=error=>/\bk_[a-z0-9_]+\b/i.exec(String(error?.message))?.[0]||"query_failed";
async function check(fn) {
  try { return {rows:await fn(),error:null}; } catch (error) { return {rows:[],error:code(error)}; }
}

export async function invoiceCoverage(crm,db,ids) {
  const [orders,recentPi,recentCi]=await Promise.all([
    lookup(crm,"order","_id",ids,orderFields,true),
    check(async()=> (await crm.query("payment_invoice",{size:70,select:piFields,orderBy:latest})).items),
    check(async()=> (await crm.query("commercial_invoice",{size:70,select:ciFields,orderBy:latest})).items),
  ]);
  const official=await mapLimited(ids,3,async id=>orderInvoices(crm,id));
  const names=orders.map(o=>o.name).filter(Boolean);
  const customers=[...new Set(orders.map(o=>reference(o.customer)).filter(Boolean))];
  const [piByOrder,ciByOrder,byName,afterSales,piByCustomer,ciByCustomer]=await Promise.all([
    check(()=>pii(crm,"order",ids)),check(()=>lookup(crm,"commercial_invoice","order",ids,ciFields)),
    check(()=>lookup(crm,"order","name",names,orderFields,true)),
    check(()=>lookup(crm,"after_sales_order","order",ids,["_id","order"])),
    check(()=>lookup(crm,"payment_invoice","customer",customers,piFields)),
    check(()=>lookup(crm,"commercial_invoice","customer",customers,ciFields)),
  ]);
  const alternate=byName.rows.filter(o=>!ids.includes(reference(o._id))&&names.includes(o.name));
  const afterIds=afterSales.rows.map(r=>reference(r._id));
  const [piByAlternate,ciByAlternate,piByAfter,ciByAfter]=await Promise.all([
    check(()=>pii(crm,"order",alternate.map(x=>reference(x._id)))),
    check(()=>lookup(crm,"commercial_invoice","order",alternate.map(x=>reference(x._id)),ciFields)),
    check(()=>pii(crm,"after_sales_order",afterIds)),
    check(()=>lookup(crm,"commercial_invoice","lookup_e44665bb2bb",afterIds,ciFields)),
  ]);
  const piOrders=[...new Set(recentPi.rows.flatMap(row=>references(row.order)))];
  const ciOrders=[...new Set(recentCi.rows.flatMap(row=>references(row.order)))];
  const found=await all(db,`SELECT p.order_id,p.order_name,max(p.order_date) AS at,
    max(CASE WHEN p.period LIKE 'orders:%' THEN p.period END) AS scope FROM preview_order p
    WHERE p.order_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM preview_item i
      WHERE i.period=p.period AND i.order_id=p.order_id AND ${applicableStaff("i.staff_id")})
    GROUP BY p.order_id ORDER BY at DESC`,JSON.stringify([...new Set([...piOrders,...ciOrders])]));
  const positive=found[0];
  let positiveCheck=null;
  if (positive) {
    try {
      const detail=await getOrder(crm,db,positive.order_id,{includeInvoices:false});
      const invoices=await orderInvoices(crm,positive.order_id);
      positiveCheck={orderName:String(detail.order.name||"").slice(0,40),month:positive.scope?.slice(-7),
        date:positive.at?new Date(positive.at).toISOString().slice(0,10):null,
        pi:invoices.payment_invoices.length,ci:invoices.commercial_invoices.length,unavailable:invoices.unavailable};
    } catch (error) { positiveCheck={error:code(error)}; }
  }
  function summary(id,index) {
    const o=orders.find(row=>reference(row._id)===id), customer=reference(o?.customer);
    const sameName=alternate.filter(row=>row.name===o?.name&&reference(row.customer)===customer);
    const relatedAfter=related(afterSales.rows,id).map(row=>reference(row._id));
    const piCustomer=customer?related(piByCustomer.rows,customer,"customer"):[];
    const ciCustomer=customer?related(ciByCustomer.rows,customer,"customer"):[];
    const officialRow=official[index];
    return {sample:index+1,orderFound:!!o,channel:o?.customer_type??null,invoiceFlag:o?.invoice_issued??null,financial:o?.financial_status_1??null,
      pi:officialRow.payment_invoices.length,ci:officialRow.commercial_invoices.length,unavailable:officialRow.unavailable,
      piByOrder:related(piByOrder.rows,id).length,ciByOrder:related(ciByOrder.rows,id).length,
      piByCustomerExact:related(piCustomer,id).length,ciByCustomerExact:related(ciCustomer,id).length,
      piByCustomerWithNoOrder:piCustomer.filter(row=>!references(row.order).length).length,
      ciByCustomerWithNoOrder:ciCustomer.filter(row=>!references(row.order).length).length,
      nameAlternates:sameName.length,altWithInvoice:sameName.filter(row=>related(piByAlternate.rows,reference(row._id)).length+
        related(ciByAlternate.rows,reference(row._id)).length).length,
      afterSaleCount:relatedAfter.length,piViaAfter:piByAfter.rows.filter(row=>references(row.after_sales_order).some(key=>relatedAfter.includes(key))).length,
      ciViaAfter:ciByAfter.rows.filter(row=>references(row.lookup_e44665bb2bb).some(key=>relatedAfter.includes(key))).length};
  }
  return {samples:ids.map(summary),recent:{pi:recentPi.rows.length,ci:recentCi.rows.length,piOrders:piOrders.length,ciOrders:ciOrders.length,
    visible:found.length,visibleWithPi:found.filter(row=>piOrders.includes(row.order_id)).length,
    visibleWithCi:found.filter(row=>ciOrders.includes(row.order_id)).length,scope:currentMonth(),positiveCheck},
    errors:Object.fromEntries(Object.entries({recentPi,recentCi,piByOrder,ciByOrder,byName,afterSales,piByCustomer,ciByCustomer,
      piByAlternate,ciByAlternate,piByAfter,ciByAfter}).filter(([,r])=>r.error).map(([key,r])=>[key,r.error]))};
}

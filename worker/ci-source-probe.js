import { dateMs, mapLimited, reference, references } from "./crm.js";
import { configuredPeople } from "./finance.js";

const core=["_id","ci_no","_createdAt","_updatedAt","order","lookup_e44665bb2bb","customer","invoice_date","currency",
  "subtotal_amount","shipping_amount","discount_amount","tax_amount","total_amount","status"];
const errorCode=error=>/\bk_[a-z0-9_]+\b/i.exec(String(error?.message))?.[0]||"query_failed";
async function attempt(fn,fallback=null) {
  try { return {data:await fn(),error:null}; } catch (error) { return {data:fallback,error:errorCode(error)}; }
}
const label=f=>f.label?.zh_CN??f.label?.en_US??(Array.isArray(f.label)?f.label.map(x=>x.text).find(Boolean):"");
function field(f) {
  const type=f.type?.name;
  const settings=f.type?.settings||{};
  const links=Object.fromEntries(Object.entries(settings).filter(([key,value])=>
    /object|lookup|field|multiple|relation|source/i.test(key)&&typeof value!=="object"&&String(value).length<100));
  const options=settings.optionList?.slice(0,15).map(o=>[o.apiName,o.label?.[0]?.text])||[];
  const detailShape=Object.fromEntries(Object.entries(settings).filter(([k,v])=>
    Array.isArray(v)&&/field|subobject/i.test(k)).map(([k,v])=>[k,v.slice(0,30).map(x=>[x.apiName,label(x),x.type?.name])]));
  return {key:f.apiName,label:label(f),type,links,options,detailShape};
}

export async function ciSourceProbe(crm,db) {
  const objects=["commercial_invoice","customer","order_details","order","credit_note","fulfillment"];
  const metaEntries=await mapLimited(objects,3,async key=>[key,await attempt(()=>crm.meta(key),{})]);
  const meta=Object.fromEntries(metaEntries.map(([key,r])=>[key,{error:r.error,
    fields:(r.data.fields||[]).filter(f=>key==="commercial_invoice"||/门店|销售|客户|发货|妥投|sku|开票|ship|sales_consultant|qty|quant|relation|fulfil|invoice|credit.note|subobject|record.page/i
      .test([f.apiName,label(f),f.type?.name].join(" "))).map(field)}]));
  const ciFields=meta.commercial_invoice.fields;
  const suspected=ciFields.filter(f=>/subobject|backlookup|record|ship|fulfil|商品|明细|发货|出库/i.test([f.key,f.label,f.type].join(" ")))
    .map(f=>f.key).filter(key=>!core.includes(key));
  const recent={orderBy:[{field:"_createdAt",direction:"desc"}]};
  const [headerRows,extras,directory]=await Promise.all([
    attempt(async()=> (await crm.query("commercial_invoice",{select:core,size:90,...recent})).items,[]),
    suspected.length?mapLimited(suspected.slice(0,10),3,async key=>[key,await attempt(async()=>{
      const {items}=await crm.query("commercial_invoice",{select:["_id",key],size:14,...recent});
      const values=items.map(row=>row[key]).filter(x=>x!=null&&x!=="");
      return {present:values.length,array:values.filter(Array.isArray).length,arrays:values.filter(Array.isArray).map(a=>a.length),
        shapes:[...new Set(values.flat().filter(value=>value&&typeof value==="object").map(x=>Object.keys(x).sort().join(",")))].slice(0,5)};
    })]):[],
    configuredPeople(db),
  ]);
  const cis=headerRows.data;
  const orders=[...new Set(cis.map(x=>reference(x.order)).filter(Boolean))].slice(0,30);
  const customers=[...new Set(cis.map(x=>reference(x.customer)).filter(Boolean))].slice(0,40);
  const [orderRows,customerRows]=await Promise.all([
    attempt(()=>crm.related("order","_id",orders,{lookup:false,select:["_id","customer","fulfil_lment_status","financial_status_1","paid_at","created_time"]}),[]),
    attempt(()=>crm.related("customer","_id",customers,{lookup:false,select:["_id","sales_consultant","channel_type"]}),[]),
  ]);
  const owners=new Set(directory.map(x=>x.staff_id));
  const grouped=new Map();
  for (const ci of cis) {
    const id=reference(ci.order);
    if (id) grouped.set(id,(grouped.get(id)||0)+1);
  }
  const status={};
  for (const ci of cis) status[String(ci.status??"unset")]=(status[String(ci.status??"unset")]||0)+1;
  const readOrders=new Map(orderRows.data.map(row=>[reference(row._id),row]));
  const readCustomers=new Map(customerRows.data.map(row=>[reference(row._id),row]));
  const sampled=cis.filter(row=>readOrders.has(reference(row.order))&&readCustomers.has(reference(row.customer)));
  return {meta,extras:Object.fromEntries(extras),coverage:{sample:cis.length,queryError:headerRows.error,
    hasOrder:cis.filter(row=>references(row.order).length).length,hasCustomer:cis.filter(row=>references(row.customer).length).length,
    hasAfterSales:cis.filter(row=>references(row.lookup_e44665bb2bb).length).length,withInvoiceDate:cis.filter(row=>dateMs(row.invoice_date)).length,
    withNonZeroTax:cis.filter(row=>Number(row.tax_amount)>0).length,withNonZeroShipping:cis.filter(row=>Number(row.shipping_amount)>0).length,
    splitOrders:[...grouped.values()].filter(n=>n>1).length,maxSplit:Math.max(0,...grouped.values()),status,
    customers:customerRows.data.length,customerError:customerRows.error,orderError:orderRows.error,
    storeHasSales:customerRows.data.filter(row=>references(row.sales_consultant).length).length,
    storeMultipleSales:customerRows.data.filter(row=>references(row.sales_consultant).length>1).length,
    storeConfigured:customerRows.data.filter(row=>references(row.sales_consultant).some(id=>owners.has(id))).length,
    crossChecked:sampled.length,crossCheckedDifferentStore:sampled.filter(row=>reference(row.customer)!==reference(readOrders.get(reference(row.order)).customer)).length,
    crossCheckedUnpaid:sampled.filter(row=>!/paid|refund/i.test(readOrders.get(reference(row.order)).financial_status_1??"")).length,
    sampleAfterfulfil:sampled.reduce((out,row)=>{
      const kind=String(readOrders.get(reference(row.order)).fulfil_lment_status??"unset");out[kind]=(out[kind]||0)+1;return out;
    },{})}};
}

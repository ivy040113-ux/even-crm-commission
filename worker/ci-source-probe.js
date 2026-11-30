import { chinaDate, condition, dateMs, mapLimited, monthFilter, number, reference, references } from "./crm.js";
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

export async function ciFulfillmentProbe(crm) {
  const candidates=["order_logistics","order_fulfillment","order_fulfillment_details","commercial_invoice_details",
    "commercial_invoice_item","ci_details","shipment","shipment_details","shipment_items",
    "package_c528e4__c__object_aadjkeb4smwls","package_c528e4__c__object_aadjkipad26ko"];
  const recent={orderBy:[{field:"_createdAt",direction:"desc"}]};
  const select=[...core,"shopify_fulfillment_id","type","pdf_attachment","pdf_url"];
  const [list,meta,sampled,monthQuery]=await Promise.all([
    attempt(()=>crm.objectList()),
    mapLimited(candidates,3,async key=>[key,await attempt(()=>crm.meta(key),{})]),
    attempt(async()=> (await crm.query("commercial_invoice",{select,size:100,...recent})).items,[]),
    attempt(async()=>await crm.query("commercial_invoice",{select:["_id"],size:1,count:true,
      conditions:monthFilter("invoice_date","2026-11","commercial_invoice")})),
  ]);
  const known=Object.fromEntries(meta.filter(([,r])=>r.data.fields?.length).map(([name,r])=>[name,r.data.fields.map(field)]));
  const knownNames=Object.keys(known);
  const orders=[...new Set(sampled.data.map(x=>reference(x.order)).filter(Boolean))].slice(0,16);
  const useful=/order|invoic|logist|fulfil|ship|detail|lineitem|sku|items|quant|门店|发货|出库|商品|明细|sku/i;
  const sampleOps=await mapLimited(knownNames,2,async key=>{
    const usefulFields=known[key].filter(f=>useful.test([f.key,f.label,f.type].join(" "))&&!/address|email|phone|pdf|tracking|number_code|waybill/i.test(f.key));
    const orderField=usefulFields.find(f=>f.type==="lookup"&&f.links.objectAPIName==="order");
    const ciField=usefulFields.find(f=>f.type==="lookup"&&f.links.objectAPIName==="commercial_invoice");
    const sample=await attempt(()=>orderField?crm.related(key,orderField.key,orders,{select:["_id",...usefulFields.map(f=>f.key)]}):
      ciField?crm.related(key,ciField.key,sampled.data.slice(0,16).map(r=>reference(r._id)),{select:["_id",...usefulFields.map(f=>f.key)]}):
      crm.query(key,{select:["_id",...usefulFields.map(f=>f.key)],size:12}).then(x=>x.items),[]);
    const fId=usefulFields.find(f=>/fulfil.*id|fulfillment ID/i.test(f.key+" "+f.label));
    const ciIds=new Set(sampled.data.map(r=>String(r.shopify_fulfillment_id??"")).filter(Boolean));
    return [key,{fields:usefulFields,error:sample.error,samples:sample.data.length,
      fulfilmentIdMatched:fId?sample.data.filter(r=>ciIds.has(String(r[fId.key]??""))).length:null,
      populated:usefulFields.map(f=>[f.key,sample.data.filter(row=>row[f.key]!=null&&row[f.key]!=="").length])}];
  });
  const rawList=list.data?.data;
  const entries=Array.isArray(rawList)?rawList:Object.values(rawList||{}).find(Array.isArray)||[];
  const found=entries.flatMap(r=>{
    if (!r||typeof r!=="object") return [];
    const api=r.apiName||r.api_name||r.objectAPIName||r.apiAlias;
    const text=label(r);
    return api&&useful.test(String(api)+" "+text)?[[api,text]]:[];
  });
  const normal=sampled.data.filter(ci=>ci.type==="order"||!ci.type&&!reference(ci.lookup_e44665bb2bb));
  const grouped=new Map();
  for (const ci of normal) {
    const id=reference(ci.order);
    if (id) grouped.set(id,[...(grouped.get(id)||[]),ci]);
  }
  const multi=[...grouped.values()].filter(rows=>rows.length>1);
  const formulaMatches=normal.filter(ci=>{
    const total=number(ci.total_amount), subtotal=number(ci.subtotal_amount);
    return total!==null&&subtotal!==null&&Math.abs(total-subtotal-(number(ci.shipping_amount)||0)
      -(number(ci.tax_amount)||0)+(number(ci.discount_amount)||0))<.02;
  }).length;
  const pdfHosts=[...new Set(normal.flatMap(ci=>{
    try { return [new URL(ci.pdf_url).hostname]; } catch { return []; }
  }))].slice(0,8);
  return {objects:{code:list.data?.code,keys:Object.keys(rawList||{}).slice(0,15),count:entries.length,found:found.slice(0,70)},
    shipments:Object.fromEntries(sampleOps),absent:candidates.filter(key=>!knownNames.includes(key)),
    coverage:{sample:sampled.data.length,error:sampled.error,normal:normal.length,orderCISplit:multi.length,
      splitInDifferentMonths:multi.filter(group=>new Set(group.map(ci=>dateMs(ci.invoice_date)).filter(Boolean)
        .map(at=>chinaDate(at).slice(0,7))).size>1).length,
      fulfillmentIds:normal.filter(ci=>ci.shopify_fulfillment_id).length,pdfAttachments:normal.filter(ci=>references(ci.pdf_attachment).length||Array.isArray(ci.pdf_attachment)&&ci.pdf_attachment.length).length,
      pdfUrls:normal.filter(ci=>ci.pdf_url).length,pdfHosts,formulaMatches,novInvoiceCount:monthQuery.data?.total,monthError:monthQuery.error}};
}

export async function ciItemProbe(crm,db) {
  const keys=["commercial_invoice_item","order_fulfillment_line","customer","credit_note"];
  const defs=Object.fromEntries(await mapLimited(keys,3,async key=>[key,await crm.meta(key)]));
  const usable=f=>/sku|variant|goods|product|price|quantity|qty|amount|discount|exclude|fulfill|commercial.invoice|sales.consultant|after.sales|credit|currency|shipp|tax|门店|销售|折扣|发货/i
    .test(String(f.apiName)+" "+label(f))&&!/phone|email|address|number_code|pdf/.test(f.apiName);
  const schemas=Object.fromEntries(keys.map(k=>[k,(defs[k].fields||[]).filter(usable).map(field)]));
  const latest={orderBy:[{field:"_createdAt",direction:"desc"}]};
  const {items:cis}=await crm.query("commercial_invoice",{size:40,select:[...core,"type","shopify_fulfillment_id"],...latest});
  const ciIds=cis.map(ci=>reference(ci._id));
  const lines=await attempt(()=>crm.related("commercial_invoice_item","commercial_invoice",ciIds,{select:[...new Set(
    ["_id","order","order_detail",...schemas.commercial_invoice_item.map(f=>f.key)])]}),[]);
  const byCI=new Map();
  for (const line of lines.data) {
    const ci=reference(line.commercial_invoice);
    byCI.set(ci,[...(byCI.get(ci)||[]),line]);
  }
  const base=cis.find(row=>byCI.has(reference(row._id))&&reference(row.customer))??cis[0];
  const customer=reference(base?.customer);
  const stores=customer?await crm.related("customer","_id",[customer],{lookup:false,select:["_id","sales_consultant"]}):[];
  const staff=reference(stores[0]?.sales_consultant);
  const nested=condition("commercial_invoice","customer",{_id:staff});
  const fieldPath=JSON.parse(nested.left.settings);
  fieldPath.fieldPath.push({objectApiName:"customer",fieldApiName:"sales_consultant"});
  nested.left.settings=JSON.stringify(fieldPath);
  const alternatives={customerIn:condition("commercial_invoice","customer",[{_id:customer}],"in"),
    customerHasAny:condition("commercial_invoice","customer",[{_id:customer}],"hasAnyOf"),nestedSales:nested};
  const filters=Object.fromEntries(await mapLimited(Object.entries(alternatives),2,async ([k,c])=>[k,await attempt(async()=>{
    const {items}=await crm.query("commercial_invoice",{size:70,select:["_id","customer"],conditions:[c],...latest});
    return {matches:items.length,includesSample:items.some(row=>reference(row._id)===reference(base?._id))};
  })]));
  const moneyFields=schemas.commercial_invoice_item.map(x=>x.key).filter(k=>/amount|price|subtotal|total|discount|tax/i.test(k));
  const numeric=lines.data.slice(0,12).map(r=>Object.fromEntries([["qty",number(r.quantity)],...moneyFields.map(k=>[k,number(r[k])])]));
  const detailed=cis.filter(ci=>byCI.has(reference(ci._id)));
  const compareTotals=Object.fromEntries(moneyFields.map(k=>[k,{withNumber:lines.data.filter(r=>number(r[k])!==null).length,
    equalsSubtotal:detailed.filter(ci=>Math.abs(byCI.get(reference(ci._id)).reduce((n,r)=>n+(number(r[k])||0),0)-(number(ci.subtotal_amount)||0))<.02).length,
    timesQtyEqualsSubtotal:detailed.filter(ci=>Math.abs(byCI.get(reference(ci._id)).reduce((n,r)=>n+(number(r[k])||0)*(number(r.quantity)||0),0)-(number(ci.subtotal_amount)||0))<.02).length}]));
  const staffSet=new Set((await configuredPeople(db)).map(row=>row.staff_id));
  const configured=staffSet.has(staff);
  return {schemas,filters,sample:{headers:cis.length,lineError:lines.error,lines:lines.data.length,hasLines:detailed.length,
    linkOrderDetail:lines.data.filter(r=>reference(r.order_detail)).length,linkedFulfillment:lines.data.filter(r=>reference(r.fulfillment_line)).length,configured},
    compareTotals,numeric};
}

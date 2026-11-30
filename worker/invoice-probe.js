import { condition, mapLimited, reference, references } from "./crm.js";

export async function invoiceProbe(crm) {
  const object="payment_invoice";
  const {items}=await crm.query(object,{size:28,orderBy:[{field:"_createdAt",direction:"desc"}]});
  const sample=items.find(record=>references(record.order).length>1)||items.find(record=>references(record.order).length);
  if (!sample) return {sampleCount:items.length,linked:false};
  const id=references(sample.order)[0];
  const checks=[
    ["containsObject","contains",{_id:id}],["equalsObject","equals",{_id:id}],
    ["containsArrayOfObjects","contains",[{_id:id}]],["equalsArrayOfObjects","equals",[{_id:id}]],
    ["containsString","contains",id],["equalsString","equals",id],
    ["containsArrayOfIds","contains",[id]],["equalsArrayOfIds","equals",[id]],
    ["inArrayOfObjects","in",[{_id:id}]],["inArrayOfIds","in",[id]],
  ];
  const results=await mapLimited(checks,3,async ([name,operator,value])=>{
    try {
      const {items}=await crm.query(object,{size:55,conditions:[condition(object,"order",value,operator)]});
      return [name,{matches:items.length,includesKnown:items.some(record=>reference(record._id)===reference(sample._id)),
        unrelated:items.filter(record=>!references(record.order).includes(id)).length}];
    } catch (error) {
      return [name,{error:/\bk_[a-z0-9_]+\b/i.exec(String(error?.message))?.[0]||/HTTP \d{3}/.exec(String(error?.message))?.[0]||"query_failed"}];
    }
  });
  return {sampleCount:items.length,associationCount:references(sample.order).length,results:Object.fromEntries(results)};
}

import { condition, mapLimited, reference, references } from "./crm.js";

export async function invoiceProbe(crm) {
  const object="payment_invoice";
  const {items}=await crm.query(object,{size:28,orderBy:[{field:"_createdAt",direction:"desc"}]});
  const sample=items.find(record=>references(record.order).length>1)||items.find(record=>references(record.order).length);
  if (!sample) return {sampleCount:items.length,linked:false};
  const id=references(sample.order).at(-1);
  const checks=[
    ["hasAnyOfObjects","hasAnyOf",[{_id:id}]],["hasAnyOfIds","hasAnyOf",[id]],
    ["containsAnyOfObjects","containsAnyOf",[{_id:id}]],["containsAnyOfIds","containsAnyOf",[id]],
    ["containsAnyObjects","containsAny",[{_id:id}]],["containsAnyIds","containsAny",[id]],
    ["isAnyOfObjects","isAnyOf",[{_id:id}]],["isAnyOfIds","isAnyOf",[id]],
    ["linkedOrderId","equals",id,true],
  ];
  const results=await mapLimited(checks,3,async ([name,operator,value,nested])=>{
    try {
      const match=condition(object,"order",value,operator);
      if (nested) {
        const path=JSON.parse(match.left.settings);
        path.fieldPath.push({fieldApiName:"_id",objectApiName:"order"});
        match.left.settings=JSON.stringify(path);
      }
      const {items}=await crm.query(object,{size:55,conditions:[match]});
      return [name,{matches:items.length,includesKnown:items.some(record=>reference(record._id)===reference(sample._id)),
        unrelated:items.filter(record=>!references(record.order).includes(id)).length}];
    } catch (error) {
      return [name,{error:/\bk_[a-z0-9_]+\b/i.exec(String(error?.message))?.[0]||/HTTP \d{3}/.exec(String(error?.message))?.[0]||"query_failed"}];
    }
  });
  let orderLinks=[];
  try {
    orderLinks=(await crm.meta("order")).filter(f=>/payment_invoice|\bpi\b|invoice|发票/i.test(
      String(f.apiName)+JSON.stringify(f.label)+JSON.stringify(f.type?.settings||{}))).map(f=>({name:f.apiName,type:f.type?.name}));
  } catch {}
  return {sampleCount:items.length,associationCount:references(sample.order).length,results:Object.fromEntries(results),orderLinks};
}

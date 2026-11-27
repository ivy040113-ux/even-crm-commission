import { condition, monthCheck, monthFilter } from "./crm.js";

export async function orderScope(period,{q,paid_month}={}) {
  const search=String(q||"").trim().slice(0,150);
  if (search) {
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(search));
    const hash=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
    return {id:"orders-search:"+hash,search};
  }
  const month=monthCheck(paid_month||period);
  return {id:(paid_month?"orders-paid:":"orders:")+month,month,paid:!!paid_month};
}

export function orderScopeFilters(scope) {
  if (scope.search) return {conditions:[condition("order","name",scope.search,"contains"),
    condition("order","email",scope.search,"contains"),condition("order","_id",scope.search)],expression:"(1 OR 2 OR 3)"};
  return {conditions:monthFilter(scope.paid?"paid_at":"created_time",scope.month),expression:"(1 AND 2)"};
}

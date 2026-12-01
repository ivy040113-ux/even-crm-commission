export const KIT_POLICY = "starter-kit-scope-v2";
const channelOptions = {
  option_5d714f6578e:"OP",
  option_d714f6578e5:"CE",
};

const brochures = ["30510131","30510134"];
const common = {
  S200M1XNAH:1, S200M1XNAZ:1, S200M1XNBH:1, S200M1XNBL:1,
  S200P1XXAH:1, S200P1XXAZ:1, S200P1XXBH:1, S200P1XXBL:1,
  B210M1AXXX:1, B210M1DXXX:1, B210K1OXXX:2, "30510088":1, "30510054":1,
  "30510131":1, "30510134":1,
};
const templates = {
  "4+6":{...common,"99990006":6,"99990003":0},
  "4+11+1":{...common,"99990006":11,"99990003":1},
};
export function starterKitTemplates() {
  return JSON.parse(JSON.stringify({policy:KIT_POLICY,channel:"OP",brochure_skus:brochures,templates}));
}
export function checkStarterKit(sourceChannel,lines) {
  const channel=channelOptions[sourceChannel];
  if (channel==="CE") return null;
  if (channel!=="OP") return {code:"kit_scope_review",reason:"missing_channel"};
  const qty=new Map();
  for (const line of lines) qty.set(line.sku,(qty.get(line.sku)||0)+(line.qty||0));
  const actual=sku=>qty.get(sku)||0;
  const reserved=actual("99990006"), gift=actual("99990003");
  const brochureQty=brochures.reduce((n,sku)=>n+actual(sku),0);
  const displayCount=["30510088","30510054"].filter(sku=>actual(sku)>0).length;
  // CRM exposes the customer channel but the sample has no per-order kit flag or component grouping.
  if (!(reserved>0||gift>0||displayCount===2||(displayCount===1&&brochureQty>0))) {
    return {code:"kit_scope_review",reason:"no_kit_signals"};
  }
  // Keep all quantities of a required SKU until CRM can distinguish same-SKU add-ons.
  const compare=option=>{
    const requirements=Object.entries(templates[option]).map(([sku,expected])=>({sku,expected,actual:actual(sku)}));
    return {option,differences:requirements.filter(x=>x.expected!==x.actual)};
  };
  const option=reserved===11||(reserved!==6&&gift>0)?"4+11+1":"4+6";
  const result=compare(option);
  return {...result,code:result.differences.length?"kit_review":null};
}

export function starterKitReviewApproved(check,review) {
  return review?.decision==="approved"&&review.kit_policy===KIT_POLICY&&
    review.kit_check===JSON.stringify(check);
}

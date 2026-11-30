import seeds from "./rule-seeds.json";
import { orderScope } from "./order-scope.js";
import { KIT_POLICY, checkStarterKit, starterKitReviewApproved } from "./starter-kit.js";
import { AppError, chinaDate, chunks, condition, dateMs, fields, mapLimited, monthCheck, monthFilter, number, reference, references, relativeMonth } from "./crm.js";
import {
  calculateCommissionTerms, commissionId, isCommissionableLine, orderKindFor,
  ruleAtOrderDate, shouldFlagUnknownSku,
} from "./commission-engine.js";
import { saveSettlementLedger } from "./ledger.js";
export { ruleAtOrderDate } from "./commission-engine.js";

const paidStatuses = new Set(["paid","refunded","partially_refunded"]);
const invalidKinds = new Set(["test_order","after_sales_order"]);
const kitReviewTypes = new Set(["kit_review","kit_scope_review"]);
const reviewTypes = new Set([...kitReviewTypes,"missing_paid_at","unknown_sku"]);
const originalCodes = {option_b5a984e0a86:"paid",option_5c8aca05eca:"partial",option_f6930531932:"cancelled"};
const ciCodes = {option_6e504448bc4:"paid",option_6bd33fb011b:"partial",option_22aeac6ec92:"cancelled"};
export const readJson = value => typeof value === "string" ? JSON.parse(value) : value;
export const round = (n, digits=2) => Math.round((n + 1e-9) * 10 ** digits) / 10 ** digits;
export const statement = (db,sql,...args)=>db.prepare(sql).bind(...args);
export const all = async (db,sql,...args)=>(await statement(db,sql,...args).all()).results;
export const one = (db,sql,...args)=>statement(db,sql,...args).first();
export const run = (db,sql,...args)=>statement(db,sql,...args).run();
const mapBy = (rows,key)=>new Map(rows.map(r=>[r[key],r]));
const crmBy = rows=>new Map(rows.map(r=>[reference(r._id),r]));
const month = value => value ? chinaDate(value).slice(0,7) : null;
const nameWords = value=>String(value||"").split(/[（(]/)[0].toLowerCase().normalize("NFKD")
  .replace(/\p{M}/gu,"").replace(/ł/g,"l").match(/[\p{L}\p{N}]+/gu)||[];
const nameKey = value=>nameWords(value).sort().join(" ");
export const isExcluded = raw=>invalidKinds.has(raw.order_type)||(raw.financial_status_1||"").toLowerCase()==="voided";

export function audit(db,actor,entity,id,action,data) {
  return statement(db,"INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at) VALUES (?,?,?,?,?,?)",
    entity,String(id),action,actor,JSON.stringify(data),Date.now());
}

async function rulesData(db, kind) {
  return (await all(db,"SELECT id,data FROM rule WHERE kind=?",kind)).map(r=>({ ...readJson(r.data), rule_id:r.id }));
}

async function crmStaff(crm) {
  const rows=await crm.all("sales_staff");
  return rows.map(r=>({staff_id:reference(r._id),name:r.sales_agent||reference(r._id)}))
    .filter(r=>r.staff_id).sort((a,b)=>a.name.localeCompare(b.name));
}

export async function directory(crm) {
  const [staff,currencyRows] = await Promise.all([crmStaff(crm),crm.all("currency")]);
  return {
    staff,
    currencies: new Map(currencyRows.map(r=>[reference(r._id),r.iso_code])),
  };
}

function skuRows(overrides) {
  const map = new Map(seeds.sku.map(([sku_key,match_type,category,commissionable,kit_role,note])=>
    [sku_key,{sku_key,match_type,category,commissionable,kit_role,note}]));
  const frame = map.get("99990006");
  if (frame) {
    frame.commissionable=0;
    frame.note="首包眼镜含 RF 并计佣；Reorder 随商品行统一计佣";
  }
  for (const override of overrides) map.set(override.sku_key,{...map.get(override.sku_key),...override});
  return [...map.values()];
}

function matchingStaff(staff,name) {
  const alias=seeds.staffAliases[name];
  if (alias) {
    if (/^\d+$/.test(alias)) return staff.filter(r=>r.staff_id===alias);
    return staff.filter(r=>r.staff_id.toLowerCase()===alias||nameKey(r.name)===alias);
  }
  return staff.filter(r=>nameKey(r.name)===nameKey(name));
}

const confirmedStaffId=name=>/^\d+$/.test(seeds.staffAliases[name]||"")?seeds.staffAliases[name]:null;

function presetRules(staff) {
  return seeds.staff.map(([staff_name,starter_rate,reorder_rate,signing_fee,settlement_currency,note])=>{
    const matches=matchingStaff(staff,staff_name);
    return {staff_id:confirmedStaffId(staff_name)||(matches.length===1?matches[0].staff_id:null),staff_name,starter_rate,reorder_rate,
      signing_fee,signing_fee_currency:signing_fee?"EUR":settlement_currency,settlement_currency,note,preset_name:staff_name};
  });
}

const storedStaff = "kind='staff' AND json_extract(data,'$.staff_id') NOT LIKE 'manual:%'";
const staffRuleOrder = "(id=json_extract(data,'$.staff_id')) DESC,json_extract(data,'$.effective_from') DESC,id DESC";
const staffRuleData = `SELECT data FROM rule WHERE ${storedStaff} AND json_extract(data,'$.staff_id')=? ORDER BY ${staffRuleOrder} LIMIT 1`;
export const staffRevisionSQL = "SELECT coalesce(max(id),0) AS rev FROM audit WHERE entity_type='staff' AND action='save'";
export const staffRevision = async db=>(await one(db,staffRevisionSQL)).rev;
export const STAFF_RULE_POLICY = "staff-rules-by-order-date-v1";

export async function configuredStaff(db) {
  // Current rows are keyed by the CRM ID. Retain legacy data and use its most
  // recent version until that person is edited in the new form.
  const rows=await all(db,`SELECT id,data FROM rule WHERE ${storedStaff}
    ORDER BY ${staffRuleOrder}`);
  const result=new Map();
  for (const r of rows) {
    const entry=readJson(r.data);
    if (!result.has(entry.staff_id)) result.set(entry.staff_id,{...entry,rule_id:r.id,configured:true});
  }
  return result;
}

const commissionFields=["starter_rate","reorder_rate","signing_fee","signing_fee_currency","settlement_currency"];
const commissionTerms=rule=>Object.fromEntries(commissionFields.map(field=>[field,rule[field]]));
const staffAuditRows=(db,staffId=null)=>staffId
  ?all(db,"SELECT id,entity_id,actor,detail,created_at FROM audit WHERE entity_type='staff' AND action='save' AND entity_id=? ORDER BY id",staffId)
  :all(db,"SELECT id,entity_id,actor,detail,created_at FROM audit WHERE entity_type='staff' AND action='save' ORDER BY id");

function staffTimeline(current,records) {
  const first=records[0]&&readJson(records[0].detail);
  const baseline=first?.previous||first||current;
  const versions=[{...commissionTerms(baseline),version_id:`staff:${current.staff_id}:initial`,effective_at:null}];
  let prior=first?.previous||null;
  let effectiveAt=0;
  const changes=records.map(row=>{
    const {previous,...after}=readJson(row.detail);
    effectiveAt=Math.max(effectiveAt,row.created_at);
    const terms=commissionTerms(after);
    if (commissionFields.some(field=>terms[field]!==versions.at(-1)[field])) {
      versions.push({...terms,version_id:`staff:${current.staff_id}:${row.id}`,effective_at:effectiveAt});
    }
    const entry={id:row.id,actor:row.actor,created_at:row.created_at,before:previous??prior,after};
    prior=after;
    return entry;
  });
  return {versions,changes};
}

export async function staffRuleHistory(db,staffId) {
  if (!staffId) throw new AppError("请选择销售");
  const [row,records]=await Promise.all([one(db,staffRuleData,staffId),staffAuditRows(db,staffId)]);
  if (!row) throw new AppError("销售规则不存在",404);
  return {items:staffTimeline(readJson(row.data),records).changes.reverse()};
}

export async function staffCommissionRules(db,configured) {
  const [current,records]=await Promise.all([configured??configuredStaff(db),staffAuditRows(db)]);
  const byStaff=new Map();
  for (const row of records) {
    if (!byStaff.has(row.entity_id)) byStaff.set(row.entity_id,[]);
    byStaff.get(row.entity_id).push(row);
  }
  return new Map([...current].map(([id,rule])=>[id,{...rule,versions:staffTimeline(rule,byStaff.get(id)||[]).versions}]));
}

export async function saveOrderRuleSnapshots(db,commissions) {
  const snapshots=commissions.filter(row=>row.commission_rule)
    .map(({order_id,staff_id,order_date,commission_rule})=>({order_id,staff_id,order_date,commission_rule}));
  for (const group of chunks(snapshots,100)) {
    await run(db,`INSERT OR IGNORE INTO order_commission_rule(order_id,staff_id,version_id,order_date,data,calculated_at)
      SELECT json_extract(value,'$.order_id'),json_extract(value,'$.staff_id'),
        json_extract(value,'$.commission_rule.version_id'),json_extract(value,'$.order_date'),
        json_extract(value,'$.commission_rule'),? FROM json_each(?)`,Date.now(),JSON.stringify(group));
  }
}

function staffRules(staff,configured) {
  const directoryNames=new Map(staff.map(r=>[r.staff_id,r.name]));
  const boundNames = new Set([...configured.values()].flatMap(r=>[nameKey(r.staff_name),nameKey(r.preset_name)]));
  const unbound=presetRules(staff).filter(r=>!configured.has(r.staff_id)&&!boundNames.has(nameKey(r.staff_name)))
    .map(r=>({...r,configured:false,rule_id:"preset:"+r.staff_name,crm_staff_name:directoryNames.get(r.staff_id)}));
  return [...[...configured.values()].map(r=>({...r,crm_staff_name:directoryNames.get(r.staff_id)})),...unbound];
}

export async function presetCoverage(crm,db) {
  const [staff,configured]=await Promise.all([crmStaff(crm),configuredStaff(db)]);
  return seeds.staff.map(([name])=>{
    const matches=matchingStaff(staff,name);
    const matched=matches.length===1?matches[0]:null;
    const words=nameWords(name).filter(x=>x.length>2);
    const candidates=matched?[]:staff.filter(r=>nameWords(r.name).some(x=>words.includes(x))).map(r=>r.name);
    const confirmed=confirmedStaffId(name);
    const saved=[...configured.values()].find(r=>r.staff_id===(matched?.staff_id||confirmed)||r.preset_name===name);
    return {name,crm:matched?"matched":confirmed?"confirmed_id":matches.length?"ambiguous":"unmatched",configured:!!saved,candidates};
  });
}

export async function ensurePresetStaff(crm,db) {
  const key="staff-presets-immediate";
  const aliasKey="staff-aliases-v2:"+JSON.stringify(seeds.staffAliases);
  const [seeded,aliasesApplied]=await Promise.all([key,aliasKey].map(id=>
    one(db,"SELECT 1 AS done FROM preview_control WHERE id=?",id)));
  if (seeded&&aliasesApplied) return;
  const [staff,configured]=await Promise.all([crmStaff(crm),configuredStaff(db)]);
  const legacy=seeded?[]:[...configured.values()].filter(r=>r.rule_id!==r.staff_id);
  const commands=legacy.flatMap(({rule_id,configured,effective_from,effective_to,...rule})=>[
    statement(db,"INSERT OR IGNORE INTO rule(kind,id,data) VALUES('staff',?,?)",rule.staff_id,JSON.stringify(rule)),
    statement(db,`INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at)
      SELECT 'staff',?,'save','system:staff-presets',?,? WHERE changes()>0`,rule.staff_id,JSON.stringify(rule),Date.now()),
  ]);
  for (const rule of presetRules(staff)) {
    const alias=Object.hasOwn(seeds.staffAliases,rule.preset_name);
    if (!rule.staff_id||(seeded&&!alias)||(!alias&&configured.has(rule.staff_id))) continue;
    commands.push(
      statement(db,`INSERT INTO rule(kind,id,data) SELECT 'staff',?,? WHERE NOT EXISTS(
        SELECT 1 FROM rule WHERE kind='staff' AND json_extract(data,'$.preset_name')=?
          AND json_extract(data,'$.staff_id')<>?)
        ON CONFLICT(kind,id) DO UPDATE SET data=json_set(rule.data,'$.staff_name',?,'$.preset_name',?)
        WHERE ?=1 AND coalesce(json_extract(rule.data,'$.preset_name'),?)=?
          AND (json_extract(rule.data,'$.staff_name') IS NOT ? OR json_extract(rule.data,'$.preset_name') IS NOT ?)`,
        rule.staff_id,JSON.stringify(rule),rule.preset_name,rule.staff_id,rule.staff_name,rule.preset_name,
        Number(alias),rule.preset_name,rule.preset_name,rule.staff_name,rule.preset_name),
      statement(db,`INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at)
        SELECT 'staff',id,'save','system:staff-presets',data,? FROM rule
        WHERE kind='staff' AND id=? AND changes()>0`,Date.now(),rule.staff_id),
    );
  }
  commands.push(
    statement(db,`UPDATE preview_month SET staff_rev=-1 WHERE period NOT LIKE 'orders%'
      AND NOT EXISTS(SELECT 1 FROM preview_control WHERE id=?)`,key),
    statement(db,"INSERT OR IGNORE INTO preview_control(id,value) VALUES(?,'true')",key),
    statement(db,"INSERT OR IGNORE INTO preview_control(id,value) VALUES(?,'true')",aliasKey),
  );
  await db.batch(commands);
}

export async function configuredPeople(db) {
  return [...(await configuredStaff(db)).values()].map(r=>({staff_id:r.staff_id,name:r.staff_name}))
    .sort((a,b)=>a.name.localeCompare(b.name));
}

export function applicableStaff(sid) {
  return `EXISTS(SELECT 1 FROM rule r WHERE r.kind='staff' AND json_extract(r.data,'$.staff_id')=${sid}
    AND json_extract(r.data,'$.staff_id') NOT LIKE 'manual:%')`;
}

export const visibleBatch = applicableStaff("b.staff_id");
export const visibleAdjustment = applicableStaff("a.staff_id");

export async function rules(crm,db) {
  const configured=configuredStaff(db);
  const [dir,customSkus,customStaff,staffVersions] = await Promise.all([
    directory(crm),rulesData(db,"sku"),configured,staffCommissionRules(db,configured),
  ]);
  const skus=skuRows(customSkus);
  return {...dir,skus,staffVersions,staffRules:staffRules(dir.staff,customStaff),
    exact:new Map(skus.filter(r=>r.match_type==="exact").map(r=>[r.sku_key,r])),
    prefixes:skus.filter(r=>r.match_type==="prefix").sort((a,b)=>b.sku_key.length-a.sku_key.length)};
}

export function classify(sku, r) {
  return r.exact.get(sku)||r.prefixes.find(item=>sku.startsWith(item.sku_key.replace(/^prefix:/,"")))||null;
}

function orderRow(raw, dir) {
  const code=reference(raw.total_currency_fcy_1);
  const currency=dir.currencies.get(code)||(/^[A-Z]{3}$/.test(code)?code:"");
  return {
    order_id:reference(raw._id), name:raw.name, order_name:raw.name,
    customer_id:reference(raw.customer), email:raw.email, currency,
    order_type:raw.order_type, financial_status:raw.financial_status_1,customer_channel:raw.customer_type,
    source_updated_at:dateMs(raw._updatedAt), source_paid_at:dateMs(raw.paid_at),
    paid_at:dateMs(raw.paid_at), created_at:dateMs(raw.created_time), total_fcy:number(raw.total_fcy),
    total_usd:number(raw.total_usd), taxes_fcy:number(raw.taxes_fcy), shipping_fcy:number(raw.shipping_fcy),
    discount_fcy:number(raw.discount_amount_fcy), discount_usd:number(raw.discount_amount_usd),
  };
}

function orderLine(raw, discounts, currency) {
  const ids=[...new Set(references(raw.lookup_8e2853ef075))];
  const values=ids.map(id=>number(discounts.get(id)?.[currency==="USD"?"shop_money_amount":"presentment_money_amount"]));
  const discount=values.some(x=>x===null)?null:values.reduce((a,b)=>a+b,0);
  const qty=number(raw.lineitem_quantity);
  const price=currency?number(raw[currency==="USD"?"lineitem_price_usd":"lineitem_price_fcy"]):null;
  const gross=qty!==null&&price!==null?price*qty:null;
  return {line_id:reference(raw._id),sku:String(raw.lineitem_sku||"").trim(),title:raw.lineitem_title,qty,
    consultant_id:reference(raw.sales_consultant), has_discount:ids.length>0,
    gross_order_currency:gross,discount_order_currency:discount,net_order_currency:gross!==null&&discount!==null?gross-discount:null};
}

function refundRow(raw, notes) {
  const note=notes.get(reference(raw.lookup_1e244ada11f));
  return {refund_id:reference(raw._id),order_id:reference(raw.order_no),sku:raw.sku,qty:number(raw.qty),
    refund_amount:number(raw.refund_amount),description:raw.description,credit_note_id:reference(raw.lookup_1e244ada11f),
    cn_no:note?.cn_no,cn_status:note?.status,created_at:dateMs(note?._createdAt)||dateMs(raw._createdAt)};
}

async function firstOrderInfo(crm,id) {
  for (let offset=0;;offset+=15) {
    const {items}=await crm.query("order",{select:["_id","created_time","order_type","financial_status_1"],size:15,offset,
      conditions:[condition("order","customer",{_id:id})],
      orderBy:[{field:"created_time",direction:"asc"},{field:"_id",direction:"asc"}]});
    const first=items.find(r=>!isExcluded(r));
    if (first||items.length<15) return {first_id:reference(first?._id),first_date:dateMs(first?.created_time)};
  }
}

function paidInfo(order, reviews) {
  const status=(order.financial_status||"").trim().toLowerCase();
  const corrected=reviews.get("missing_paid_at");
  if (!order.paid_at && corrected?.decision==="approved") order.paid_at=dateMs(corrected.resolution+"T00:00:00+08:00");
  if (paidStatuses.has(status) && order.paid_at) return {payment_status:"paid",paid_at:order.paid_at,paid_month:month(order.paid_at),payment_source:"order_paid_at"};
  if (paidStatuses.has(status)) return {payment_status:"review",paid_at:null,paid_month:null,payment_source:"missing_paid_at"};
  return {payment_status:["partial","partially_paid"].includes(status)?"partial":"pending",paid_at:order.paid_at,paid_month:null,payment_source:"order_status"};
}

export function applyStaffCommission(row,staffRule) {
  const rule=ruleAtOrderDate(staffRule,row.order_date);
  const terms=calculateCommissionTerms({base:row.net_base_usd,orderKind:row.order_kind,rule,
    includeSigningFee:row.order_kind==="first"&&!(row.exceptions||[]).some(x=>x.code==="no_commissionable")});
  const rate=terms.rate;
  const pre=terms.productCommission??0;
  const refundItems=rate>0?(row.refund_bases||[]).map(({base,...event})=>({...event,amount:base*rate})):[];
  const refund=round(Math.min(pre,refundItems.reduce((n,x)=>n+x.amount,0)),6);
  const exceptions=(row.exceptions||[]).filter(x=>!["missing_rate","missing_order_date"].includes(x.code));
  if (row.staff_id&&!staffRule) exceptions.push({code:"missing_rate",message:"销售未配置佣金规则"});
  if (staffRule&&!rule) exceptions.push({code:"missing_order_date",message:"订单缺少下单时间，无法确认适用费率"});
  const fee=terms.signingFee??0;
  const safeFee=fee*(pre?Math.max(0,Math.min(1,(pre-refund)/pre)):1);
  const eligible=Number(row.payment_status==="paid"&&!!row.paid_month&&!exceptions.length&&(pre>0||fee>0));
  return {...row,commission_id:commissionId(row.order_id,row.staff_id),eligible,exceptions,rate,rule_id:staffRule?.rule_id??null,commission_rule:rule,
    settlement_currency:rule?.settlement_currency,
    pre_refund_commission_usd:pre,refund_before_usd:refund,commission_usd:round(Math.max(0,pre-refund),6),
    signing_fee:fee,signing_fee_due:safeFee,signing_fee_currency:terms.signingCurrency,refund_items:refundItems};
}

export function calculate(order, lines, firstId, r, reviews=new Map(), refunds=[], afterSales=[], refundCutoffs=new Map()) {
  if (isExcluded({order_type:order.order_type,financial_status_1:order.financial_status})) return [];
  const order_kind=orderKindFor(order.order_id,firstId);
  const isFirst=order_kind==="first";
  const kit_check=isFirst?checkStarterKit(order.customer_channel,lines):null;
  const kitReview=reviews.get(kit_check?.code);
  const kitApproved=starterKitReviewApproved(kit_check,kitReview);
  const kit_type=kit_check?.code
    ?kitApproved&&kitReview.resolution==="special"?"特殊首包":""
    :kit_check?.option||"";
  const payment=paidInfo(order,reviews);
  const issues=[];
  const issue=(code,message)=>({code,message});
  if (payment.payment_status==="review") issues.push(issue("missing_paid_at","已付订单缺最终回款日期"));
  if (!order.customer_id) issues.push(issue("missing_customer","订单缺客户，无法判断首包"));
  if (!order.currency) issues.push(issue("missing_currency","订单缺币种，无法确定计佣金额"));
  if (!kitApproved&&kit_check?.code==="kit_review") {
    issues.push(issue("kit_review",`Starter Kit 与 ${kit_check.option} 配置不符（${kit_check.differences.length} 项）`));
  }
  if (!kitApproved&&kit_check?.code==="kit_scope_review") {
    const message=kit_check.reason==="missing_channel"?"缺少可识别的订单渠道":"OP 首单缺少套装标识商品";
    issues.push(issue("kit_scope_review",message+"，待确认是否为 Starter Kit"));
  }
  if (!refunds.length && afterSales.some(x=>x.refund_status==="refunded"&&number(x.refund))) {
    issues.push(issue("refund_unallocated","售后单已退款但缺 SKU 退款明细"));
  }
  const allocated=lines.some(l=>l.has_discount);
  const header=(order.currency==="USD"?order.discount_usd:order.discount_fcy)||0;
  const group=new Map();
  const lineIssues=new Map();
  const positive=lines.map(line=>{
    if (line.consultant_id&&!group.has(line.consultant_id)) group.set(line.consultant_id,[]);
    const local=lineIssues.get(line.consultant_id)||[];
    lineIssues.set(line.consultant_id,local);
    const rule=classify(line.sku,r);
    if (shouldFlagUnknownSku(order_kind,line.sku,rule)&&line.qty>0) local.push(issue("unknown_sku",`未归类 SKU：${line.sku||"（空）"}`));
    if (line.has_discount&&line.discount_order_currency===null) local.push(issue("discount_missing","订单行关联的原币折扣无法读取"));
    const included=isCommissionableLine(order_kind,line.sku,rule);
    if (included&&line.gross_order_currency===null) local.push(issue("missing_line_amount","计佣商品缺原币单价或数量"));
    return included?{line,rule}:null;
  }).filter(Boolean);
  const total=positive.reduce((n,item)=>n+Math.max(0,item.line.gross_order_currency||0),0);
  for (const {line,rule} of positive) {
    const gross=line.gross_order_currency||0;
    const useHeader=!allocated&&header&&total>0&&gross>0;
    const discount=useHeader?header*gross/total:line.discount_order_currency||0;
    const net=Math.max(0,gross-discount);
    if (line.discount_order_currency!==null) line.discount_order_currency=round(discount,6);
    if (line.gross_order_currency!==null&&line.discount_order_currency!==null) line.net_order_currency=round(net,6);
    const items=group.get(line.consultant_id)||[];
    items.push({line_id:line.line_id,sku:line.sku,title:line.title,qty:line.qty,category:rule?.category||"reorder_product",kit_role:rule?.kit_role||null,
      currency:order.currency,gross_usd:round(gross,6),discount_usd:round(discount,6),net_usd:round(net,6),
      discount_source:useHeader?"订单头折扣按计佣商品分摊":line.has_discount?"CRM 行级折扣":"无折扣"});
    group.set(line.consultant_id,items);
  }
  if (!group.size) group.set("",[]);
  const activeRefunds=refunds.filter(x=>["active","option_active"].includes(x.cn_status||"active"));
  for (const refund of activeRefunds) {
    if (refund.sku && refund.sku!=="SHIPPING" && !lines.some(l=>l.sku===refund.sku)) {
      issues.push(issue("refund_unallocated",`退款 SKU ${refund.sku} 无原订单商品`));
    }
  }
  return Array.from(group,([sid,items])=>{
    const errors=[...issues,...(lineIssues.get(sid)||[])];
    const rule=r.staffVersions.get(sid);
    if (!sid && items.some(x=>x.gross_usd)) errors.push(issue("missing_staff","计佣商品行缺销售顾问"));
    if (!items.length) errors.push(issue("no_commissionable","无计佣主品"));
    const exceptions=errors.filter(x=>kitReviewTypes.has(x.code)||!reviewTypes.has(x.code)||reviews.get(x.code)?.decision!=="approved");
    const sum=key=>items.reduce((total,x)=>total+x[key],0);
    const cutoff=refundCutoffs.get(sid);
    const refund_bases=activeRefunds.flatMap(refund=>{
      if (cutoff&&refund.created_at>cutoff) return [];
      const qty=positive.reduce((total,x)=>total+(x.line.sku===refund.sku?(x.line.qty||0):0),0);
      if (!(qty>0&&refund.qty>0)) return [];
      const base=items.reduce((total,item)=>total+(item.sku===refund.sku?item.net_usd*Math.min(qty,refund.qty)/qty:0),0);
      return base>0?[{key:refund.credit_note_id||refund.refund_id,at:refund.created_at,base}]:[];
    });
    const staff_name=rule?.staff_name||r.staff.find(x=>x.staff_id===sid)?.name||sid;
    return applyStaffCommission({order_id:order.order_id,order_name:order.name,order_date:order.created_at,order_kind,kit_type,kit_check,
      source_updated_at:order.source_updated_at,source_paid_at:order.source_paid_at,staff_id:sid,staff_name,currency:order.currency,
      exceptions,gross_base_usd:round(sum("gross_usd"),6),discount_usd:round(sum("discount_usd"),6),net_base_usd:round(sum("net_usd"),6),
      refund_bases,detail:JSON.stringify({line_details:items,payment_source:payment.payment_source}),...payment},rule);

  });
}

export async function firstOrdersForPreview(crm,db,ids) {
  if (!ids.length) return [];
  const checked=Date.now();
  const known=new Map((await all(db,`SELECT customer.id,customer.first_id FROM preview_customer customer
    JOIN json_each(?) ids ON ids.value=customer.id WHERE customer.checked_at>=?`,JSON.stringify(ids),checked-8*3600000))
    .map(row=>[row.id,row.first_id]));
  const missing=ids.filter(id=>!known.has(id));
  const updates=await mapLimited(missing,5,async id=>({id,...await firstOrderInfo(crm,id)}));
  if (updates.length) await run(db,`INSERT OR REPLACE INTO preview_customer(id,first_id,first_date,checked_at)
    SELECT json_extract(value,'$.id'),json_extract(value,'$.first_id'),json_extract(value,'$.first_date'),?
    FROM json_each(?)`,checked,JSON.stringify(updates));
  for (const value of updates) known.set(value.id,value.first_id);
  return ids.map(id=>known.get(id));
}

export async function hydrate(crm,db,source,{customerNames=false,preview=false}={}) {
  if (!source.length) return [];
  const ids=source.map(o=>reference(o._id));
  const customers=[...new Set(source.map(o=>reference(o.customer)).filter(Boolean))];
  const validCustomers=[...new Set(source.filter(o=>!isExcluded(o)).map(o=>reference(o.customer)).filter(Boolean))];
  const [r,rawLines,firsts,reviewRows,refundsRaw,after,customersRaw,paidSnapshots] = await Promise.all([
    rules(crm,db), crm.related("order_details","order",ids),
    preview?firstOrdersForPreview(crm,db,validCustomers):mapLimited(validCustomers,4,async id=>(await firstOrderInfo(crm,id)).first_id),
    all(db,`SELECT id,data FROM rule WHERE kind='review' AND json_extract(data,'$.order_id') IN (${ids.map(()=>"?").join(",")})`,...ids),
    crm.related("refund_details","order_no",ids),crm.related("after_sales_order","order",ids),
    customerNames?crm.related("customer","_id",customers,{lookup:false}):[],
    preview?all(db,`SELECT i.order_id,i.staff_id,coalesce(json_extract(b.data,'$.locked_at'),
      json_extract(b.data,'$.confirmed_at')) AS cutoff FROM batch b JOIN job_item i ON i.job_id=b.job_id AND i.staff_id=b.staff_id
      WHERE b.status='paid' AND i.eligible=1 AND i.order_id IN(SELECT value FROM json_each(?))`,JSON.stringify(ids)):[],
  ]);
  const [discountRows,notes]=await Promise.all([
    crm.related("order_details_discount","_id",rawLines.flatMap(l=>references(l.lookup_8e2853ef075)),{lookup:false}),
    crm.related("credit_note","_id",refundsRaw.map(x=>reference(x.lookup_1e244ada11f)),{lookup:false}),
  ]);
  const discounts=crmBy(discountRows), memo=crmBy(notes), people=crmBy(customersRaw);
  const customerFirst=new Map(validCustomers.map((id,i)=>[id,firsts[i]]));
  const review=reviewRows.map(x=>readJson(x.data));
  const results=source.map(raw=>{
    const order=orderRow(raw,r);
    order.customer_name=people.get(order.customer_id)?.client_name;
    const sourceLines=rawLines.filter(l=>reference(l.order)===order.order_id);
    const lines=sourceLines.map(l=>orderLine(l,discounts,order.currency));
    const relatedAfter=after.filter(x=>reference(x.order)===order.order_id);
    const refunds=refundsRaw.filter(x=>reference(x.order_no)===order.order_id).map(x=>refundRow(x,memo));
    const reviews=review.filter(x=>x.order_id===order.order_id);
    const refundCutoffs=new Map(paidSnapshots.filter(item=>item.order_id===order.order_id).map(item=>[item.staff_id,item.cutoff]));
    const commissions=calculate(order,lines,customerFirst.get(order.customer_id),r,mapBy(reviews,"review_type"),refunds,relatedAfter,refundCutoffs);
    const links=preview?{
      order_details:sourceLines.map(l=>reference(l._id)),
      order_details_discount:sourceLines.flatMap(l=>references(l.lookup_8e2853ef075)),
      after_sales_order:relatedAfter.map(x=>reference(x._id)),
      refund_details:refunds.map(x=>x.refund_id),
      credit_note:refunds.map(x=>x.credit_note_id),
    }:undefined;
    return {order,lines,commissions,refunds,reviews,after_sales:relatedAfter.map(afterSale),links};
  });
  await saveOrderRuleSnapshots(db,results.flatMap(result=>result.commissions));
  await saveSettlementLedger(db,results.flatMap(result=>result.commissions));
  return results;
}

export async function orderIndex(crm,db,source) {
  const headers=source.filter(r=>!isExcluded(r));
  const ids=headers.map(r=>reference(r._id));
  if (!ids.length) return [];
  const customers=[...new Set(headers.map(r=>reference(r.customer)).filter(Boolean))];
  const [lines,first]=await Promise.all([
    crm.related("order_details","order",ids,{select:["_id","order","sales_consultant"]}),
    firstOrdersForPreview(crm,db,customers),
  ]);
  const firstByCustomer=new Map(customers.map((id,i)=>[id,first[i]]));
  return headers.map(raw=>{
    const id=reference(raw._id), customer=reference(raw.customer);
    const assigned=lines.filter(l=>reference(l.order)===id);
    return {
      order:{order_id:id,order_name:raw.name,customer_id:customer,paid_at:dateMs(raw.paid_at),
        order_date:dateMs(raw.created_time),kind:id===firstByCustomer.get(customer)?"first":"reorder",issues:[]},
      items:[...new Set(assigned.map(l=>reference(l.sales_consultant)).filter(Boolean))]
        .map(staff_id=>({order_id:id,staff_id,eligible:0,data:{}})),
      links:assigned.map(l=>({kind:"order_details",source_id:reference(l._id),order_id:id})),
    };
  });
}

export async function getOrders(crm,db,q) {
  const period=monthCheck(q.get("period"));
  const scope=await orderScope(period,Object.fromEntries(q));
  const size=12, requested=Math.max(1,Number.parseInt(q.get("page"),10)||1);
  if (!(await configuredPeople(db)).length) return {items:[],total:0,pages:0,page:1,size,phase:"ready"};
  const index=await one(db,"SELECT phase,error FROM preview_month WHERE period=?",scope.id);
  if (!index||index.phase==="scan"||index.phase==="work") {
    return {items:[],page:1,size,pages:null,total:null,phase:index?.phase||"scan",error:index?.error??null};
  }
  const staff=q.get("staff_id")||"", kind=q.get("order_kind")||"";
  const base=`FROM preview_order p WHERE p.period=? AND (?='' OR p.kind=?)
    AND EXISTS(SELECT 1 FROM preview_item i WHERE i.period=p.period AND i.order_id=p.order_id
      AND (?='' OR i.staff_id=?) AND ${applicableStaff("i.staff_id")})`;
  const params=[scope.id,kind,kind,staff,staff];
  const {n:total}=await one(db,"SELECT count(*) AS n "+base,...params);
  const pages=Math.ceil(total/size), page=Math.max(1,Math.min(requested,pages));
  const matches=await all(db,"SELECT p.order_id "+base+" ORDER BY p.order_date DESC,p.order_id DESC LIMIT ? OFFSET ?",...params,size,(page-1)*size);
  const ids=matches.map(r=>r.order_id);
  const headers=await crm.related("order","_id",ids,{lookup:false});
  const hydrated=await hydrate(crm,db,headers,{preview:true});
  const byId=new Map(hydrated.map(({order,commissions})=>[order.order_id,{...order,commissions:commissions
    .filter(c=>c.rule_id&&(!staff||c.staff_id===staff))}]));
  const changed=ids.filter(id=>!byId.get(id)?.commissions.some(c=>!kind||c.order_kind===kind));
  if (changed.length) {
    await db.batch([
      statement(db,`INSERT OR IGNORE INTO preview_queue(period,order_id) SELECT ?,value FROM json_each(?)`,scope.id,JSON.stringify(changed)),
      statement(db,"UPDATE preview_month SET phase='work' WHERE period=?",scope.id),
    ]);
    return {items:[],total:null,pages:null,page,size,phase:"work"};
  }
  return {items:ids.map(id=>byId.get(id)).filter(r=>r?.commissions.length).map(r=>({
    order_id:r.order_id,order_name:r.order_name,order_type:r.order_type,paid_at:r.paid_at,
    commissions:r.commissions.map(c=>({commission_id:c.commission_id,order_kind:c.order_kind,staff_id:c.staff_id,staff_name:c.staff_name,currency:c.currency,
      commission_usd:c.commission_usd,signing_fee:c.signing_fee,signing_fee_currency:c.signing_fee_currency,
      eligible:c.eligible,payment_status:c.payment_status,paid_month:c.paid_month})),
  })),total,pages,page,size,phase:"ready"};
}

function paymentItem(r, commercial=false) {
  return {invoice_id:reference(r._id),pi_no:r.pi_no,ci_no:r.ci_no,order_id:references(r.order)[0],
    created_at:dateMs(r._createdAt),status:r.status,payment_status:(commercial?ciCodes:originalCodes)[r.status]||"pending"};
}
function afterSale(r) {
  return {after_sales_id:reference(r._id),as_no:r.as_id,order_id:reference(r.order),description:r.description,
    created_at:dateMs(r._createdAt),currency:r.currency_code,refund_amount:number(r.refund),refund_status:r.refund_status};
}
function creditNote(r) {
  return {credit_note_id:reference(r._id),cn_no:r.cn_no,amount:number(r.amount),status:r.status,currency:r.currency_code,
    created_at:dateMs(r._createdAt),updated_at:dateMs(r._updatedAt)};
}

export async function orderInvoices(crm,id) {
  const [payment,commercial]=await Promise.allSettled([
    crm.all("payment_invoice",{conditions:[condition("payment_invoice","order",[{_id:id}],"hasAnyOf")]}),
    crm.related("commercial_invoice","order",[id]),
  ]);
  const linkedPayments=payment.status==="fulfilled"?payment.value.filter(row=>references(row.order).includes(id)):[];
  if (payment.status==="rejected") {
    console.warn("CRM PI lookup failed",payment.reason instanceof AppError?payment.reason.message:payment.reason?.name);
  }
  return {
    payment_invoices:linkedPayments.map(row=>({...paymentItem(row),order_id:id})),
    commercial_invoices:commercial.status==="fulfilled"?commercial.value.map(r=>paymentItem(r,true)):[],
    unavailable:[...(payment.status==="rejected"?["PI"]:[]),...(commercial.status==="rejected"?["CI"]:[])],
  };
}

export async function getOrder(crm,db,id,{includeInvoices=true,includeKitReviewData=false}={}) {
  const {items}=await crm.query("order",{conditions:[condition("order","_id",id)],size:2});
  if (!items.length) throw new AppError("订单不存在",404);
  const [detail]=await hydrate(crm,db,items,{customerNames:true});
  const configured=detail.commissions.filter(c=>c.rule_id);
  if (!configured.length) throw new AppError("订单不存在",404);
  const visible=new Set(configured.map(c=>c.staff_id));
  const lines=detail.lines.filter(l=>visible.has(l.consultant_id));
  const mixed=lines.length!==detail.lines.length;
  const commissions=mixed&&!includeKitReviewData?configured.map(c=>({...c,kit_check:null})):configured;
  const hiddenSkus=new Set(detail.lines.filter(l=>!visible.has(l.consultant_id)).map(l=>l.sku));
  const [invoices,linked]=await Promise.all([
    includeInvoices?orderInvoices(crm,id):{payment_invoices:[],commercial_invoices:[]},
    all(db,`SELECT b.*, j.data AS item FROM batch b JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id
      WHERE j.order_id=? AND j.eligible=1 AND b.status<>'draft' AND ${visibleBatch} ORDER BY b.period DESC`,id),
  ]);
  const order=mixed?{...detail.order,total_fcy:null,total_usd:null,taxes_fcy:null,shipping_fcy:null,discount_fcy:null,discount_usd:null}:detail.order;
  return {order,lines,commissions,reviews:detail.reviews,refunds:mixed?detail.refunds.filter(x=>x.sku&&!hiddenSkus.has(x.sku)):detail.refunds,
    after_sales:mixed?[]:detail.after_sales,...invoices,
    batches:linked.filter(r=>visible.has(r.staff_id)).map(r=>({...readJson(r.data),batch_id:r.batch_id,period:r.period,status:r.status,currency:r.currency,
      amount:readJson(r.item).settlement_amount,line_kind:"original"}))};
}

async function visibleReceiptOrders(crm,db,ids) {
  const [headers,lines,configured]=await Promise.all([
    crm.related("order","_id",ids,{lookup:false,select:["_id","order_type","financial_status_1","name"]}),
    crm.related("order_details","order",ids,{select:["_id","order","sales_consultant"]}),
    configuredStaff(db),
  ]);
  const allowed=new Set(lines.filter(l=>configured.has(reference(l.sales_consultant))).map(l=>reference(l.order)));
  return new Map(headers.filter(r=>!isExcluded(r)&&allowed.has(reference(r._id))).map(r=>[reference(r._id),r.name]));
}

export async function receipts(crm,db,kind,page) {
  const offset=(page-1)*50, orderBy=[{field:"_createdAt",direction:"desc"}];
  if (kind==="payments") {
    const {items}=await crm.query("payment_invoice",{size:50,offset,orderBy});
    const rows=items.map(r=>paymentItem(r));
    const names=await visibleReceiptOrders(crm,db,rows.map(x=>x.order_id));
    const visible=rows.filter(r=>names.has(r.order_id)).map(r=>({...r,order_name:names.get(r.order_id)}));
    return {items:visible,status_options:{},total:visible.length,page,size:50};
  }
  const [sales,notes]=await Promise.all([crm.query("after_sales_order",{size:50,offset,count:true,orderBy}),
    crm.query("credit_note",{size:50,offset,count:true,orderBy})]);
  const rows=sales.items.map(afterSale);
  const names=await visibleReceiptOrders(crm,db,[...rows.map(x=>x.order_id),...notes.items.flatMap(n=>references(n.order_no))]);
  const visible=rows.filter(r=>names.has(r.order_id)).map(r=>({...r,order_name:names.get(r.order_id)}));
  const refunds=notes.items.filter(r=>references(r.order_no).some(id=>names.has(id))).map(creditNote);
  return {items:visible,credit_notes:refunds,total:Math.max(visible.length,refunds.length),page,size:50};
}

export async function fxRows(db,period=null) {
  return (await rulesData(db,"fx")).filter(r=>!period||r.period===period).sort((a,b)=>b.period.localeCompare(a.period)||a.currency.localeCompare(b.currency));
}

export function exchange(quotes,source,target,value) {
  if (!value) return {amount:0,quote:null};
  if (source===target) return {amount:round(value),quote:{source,target,rate:1,source_name:"同币种"}};
  const input=quotes.get(source), output=quotes.get(target);
  if (!input||!output) throw new AppError(`缺少月度汇率：${[source,target].filter(c=>!quotes.has(c)).join("、")}`);
  const rate=input.quote_cny/output.quote_cny;
  return {amount:round(value*rate),quote:{source,target,rate,source_cny_per_100:input.quote_cny,
    target_cny_per_100:output.quote_cny,rate_date:output.rate_date,source_name:output.source_name}};
}

export async function saveRule(db,crm,actor,kind,data,kitCheck=null) {
  let id, value;
  if (kind==="staff") {
    const {staff_id,starter_rate,reorder_rate,signing_fee,signing_fee_currency,settlement_currency,note}=data;
    if (typeof staff_id!=="string"||!staff_id||staff_id.startsWith("manual:")||
       ![starter_rate,reorder_rate].every(v=>Number.isFinite(v)&&v>=0&&v<=1)
       ||!Number.isFinite(signing_fee)||signing_fee<0||![signing_fee_currency,settlement_currency].every(v=>/^[A-Z]{3}$/.test(v||""))) {
      throw new AppError("请核对人员规则、费率和币种");
    }
    const {data:previousData}=await one(db,staffRuleData,staff_id)||{};
    const existing=previousData?readJson(previousData):null;
    const staff_name=existing?.staff_name||(await crmStaff(crm)).find(r=>r.staff_id===staff_id)?.name;
    if (!staff_name) throw new AppError("请从 CRM 名单选择销售");
    const preset_name=seeds.staff.some(([name])=>name===data.preset_name)?data.preset_name:existing?.preset_name;
    if (data.preset_name&&existing&&existing.preset_name!==preset_name) throw new AppError("该 CRM 销售已有配置，请选择其他人员");
    value={staff_id,staff_name,starter_rate,reorder_rate,signing_fee,signing_fee_currency,settlement_currency,note,preset_name};
    const savedData=JSON.stringify(value);
    const result=await db.batch([
      statement(db,`INSERT INTO rule(kind,id,data) SELECT 'staff',?,? WHERE (${staffRuleData}) IS ?
        AND NOT EXISTS(SELECT 1 FROM rule
        WHERE kind='staff' AND json_extract(data,'$.preset_name')=? AND json_extract(data,'$.staff_id')<>?)
        ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE rule.data<>excluded.data`,
        staff_id,savedData,staff_id,previousData??null,preset_name??null,staff_id),
      statement(db,`INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at)
        SELECT 'staff',?,'save',?,?,? WHERE changes()>0`,staff_id,actor,
        JSON.stringify({...value,previous:previousData?readJson(previousData):null}),Date.now()),
    ]);
    if (!result[0].meta.changes&&(await one(db,staffRuleData,staff_id))?.data!==savedData) {
      throw new AppError("销售配置刚发生变化，请重新打开后核对",409);
    }
    return {ok:true,revision:await staffRevision(db)};
  } else if (kind==="fx") {
    const period=monthCheck(data.period);
    const currency=String(data.currency||"").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)||!(data.quote_cny>0)||!Number.isFinite(data.quote_cny)
      ||!data.rate_date?.startsWith(relativeMonth(period,-1)+"-")||!data.source_name) throw new AppError("请核对上月汇率日期、币种、报价和来源");
    id=period+":"+currency;
    value={period,currency,quote_cny:data.quote_cny,rate_date:data.rate_date,source_name:data.source_name};
  } else if (kind==="sku") {
    const current=(await rules(crm,db)).skus.find(x=>x.sku_key===data.sku_key);
    if (!current) throw new AppError("SKU 规则不存在");
    id=current.sku_key;
    value={...current,commissionable:data.commissionable?1:0};
  } else if (kind==="review") {
    if (!data.order_id||!reviewTypes.has(data.code)||!["resolve","ignore"].includes(data.action)||!data.note?.trim()) {
      throw new AppError("请选择复核结论并填写备注");
    }
    if (data.code==="missing_paid_at"&&data.action==="resolve"&&!/^\d{4}-\d{2}-\d{2}$/.test(data.resolution||"")) {
      throw new AppError("请录入最终回款日期");
    }
    const kitReview=kitReviewTypes.has(data.code);
    if (kitReview) {
      if (kitCheck?.code!==data.code) throw new AppError("首包情况已更新，请重新打开订单核对",409);
      const allowed=data.resolution==="special"||(data.code==="kit_scope_review"&&data.resolution==="non_kit");
      if (data.action==="resolve"&&!allowed) throw new AppError("请选择有效的首包复核结论");
    }
    id=data.order_id+":"+data.code;
    value={order_id:data.order_id,review_type:data.code,decision:data.action==="resolve"?"approved":"rejected",
      resolution:data.resolution,note:data.note,reviewed_by:actor,reviewed_at:Date.now()};
    if (kitReview) Object.assign(value,{kit_policy:KIT_POLICY,kit_check:JSON.stringify(kitCheck)});
  } else throw new AppError("规则类型无效");
  await db.batch([statement(db,`INSERT INTO rule(kind,id,data) VALUES(?,?,?)
     ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data`,kind,id,JSON.stringify(value)),
    audit(db,actor,kind,id,"save",value)]);
  return {ok:true};
}

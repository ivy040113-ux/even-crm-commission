const base = "https://ae-openapi.feishu.cn";
const pageSize = 100;
const memo = new Map();
let auth;

export const fields = {
  order: ["_id","_updatedAt","name","customer","customer_type","financial_status_1","paid_at","order_type","total_fcy","total_usd","shipping_fcy","taxes_fcy","discount_amount_fcy","discount_amount_usd","created_time","email","total_currency_fcy_1"],
  order_details: ["_id","order","lineitem_sku","lineitem_title","lineitem_quantity","lineitem_price_fcy","lineitem_price_usd","lookup_8e2853ef075","sales_consultant"],
  order_details_discount: ["_id","shop_money_amount","presentment_money_amount"],
  sales_staff: ["_id","sales_agent","status"],
  customer: ["_id","client_name"],
  currency: ["_id","iso_code"],
  payment_invoice: ["_id","_createdAt","pi_no","order","status"],
  commercial_invoice: ["_id","_createdAt","ci_no","order","status"],
  after_sales_order: ["_id","_createdAt","as_id","order","refund","refund_status","description","currency_code"],
  credit_note: ["_id","_createdAt","_updatedAt","cn_no","order_no","amount","status","currency_code"],
  refund_details: ["_id","_createdAt","order_no","lookup_1e244ada11f","description","qty","sku","unit_price","refund_amount"],
};

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function reference(value) {
  if (value == null) return "";
  return String(typeof value === "object" ? value._id ?? "" : value);
}

export function references(value) {
  return (Array.isArray(value) ? value : [value]).map(reference).filter(Boolean);
}

export function number(value) {
  if (value == null || value === "") return null;
  if (typeof value === "object") value = value.amount ?? value.value;
  const result = Number(value);
  return value == null || !Number.isFinite(result) ? null : result;
}

export function dateMs(value) {
  const n = number(value);
  if (n !== null) return n && Math.abs(n) < 1e12 ? n * 1000 : n;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date : null;
}

export function chinaDate(ms = Date.now()) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

export function currentMonth() {
  return chinaDate().slice(0,7);
}

export function monthCheck(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period || "")) throw new AppError("请选择有效月份");
  return period;
}

export function relativeMonth(period, diff) {
  const [y,m] = monthCheck(period).split("-").map(Number);
  return new Date(Date.UTC(y, m-1+diff, 1)).toISOString().slice(0,7);
}

export function condition(object, field, value, operator = "equals") {
  return {
    operator,
    left: { type: "metadataVariable", settings: JSON.stringify({fieldPath:[{fieldApiName:field,objectApiName:object}]}) },
    right: {type:"constant",settings:JSON.stringify({data:value})},
  };
}

export function monthFilter(field, period, object = "order") {
  const start = Date.parse(monthCheck(period)+"-01T00:00:00+08:00");
  const end = Date.parse(relativeMonth(period,1)+"-01T00:00:00+08:00");
  return [condition(object,field,start-1,"greaterThan"), condition(object,field,end,"lessThan")];
}

export function chunks(values, size) {
  const groups = [];
  for (let i=0; i<values.length; i+=size) groups.push(values.slice(i,i+size));
  return groups;
}

export async function mapLimited(items, size, fn) {
  const results = [];
  for (const group of chunks(items,size)) results.push(...await Promise.all(group.map(fn)));
  return results;
}

async function fetchJson(url, headers, body) {
  const stage = url.endsWith("/appToken") ? "authorization" : "records";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, {method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",...headers},
      body:JSON.stringify(body),signal:controller.signal,redirect:"manual"});
    if (resp.status>=300 && resp.status<400) throw new AppError("飞书 CRM 返回了意外的跳转响应",502);
    if (!resp.ok) throw new AppError(`飞书 CRM 请求失败 (HTTP ${resp.status})`,502);
    try {
      return await resp.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      console.error("CRM returned an invalid response",stage);
      throw new AppError("飞书 CRM 返回了无法解析的响应",502);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (controller.signal.aborted) {
      console.error("CRM upstream timeout",stage);
      throw new AppError("飞书 CRM 响应超时，请稍后刷新",502);
    }
    const message = String(error?.message || "");
    const detail = message
      .replace(/(?:https?:\/\/\S+|[\da-f]{18,}|c_[\da-f]{12,})/gi,"[redacted]")
      .replace(/[\n\r]/g," ").slice(0,140);
    console.error("CRM upstream transport failed",stage,error?.name,detail);
    throw new AppError("站点无法连接飞书 CRM，请稍后刷新",502);
  } finally {
    clearTimeout(timer);
  }
}

export function configured(env) {
  return Boolean(env.CRM_CLIENT_ID && env.CRM_CLIENT_SECRET && /^\w+$/.test(env.CRM_NAMESPACE || "package_c528e4__c"));
}

async function token(env) {
  if (!configured(env)) throw new AppError("请在 Sites 后端密钥配置中设置 CRM 凭证",503);
  if (auth && auth.expiry > Date.now() + 300000) return auth.value;
  const body = await fetchJson(base+"/auth/v1/appToken",{}, {
    clientId: env.CRM_CLIENT_ID,
    clientSecret: env.CRM_CLIENT_SECRET,
  });
  if (String(body.code) !== "0" || !body.data?.accessToken) throw new AppError("飞书 CRM 鉴权失败",502);
  auth = {value:body.data.accessToken,expiry:dateMs(body.data.expireTime)||Date.now()+3600000};
  return auth.value;
}

export function makeCRM(env, {fresh = false} = {}) {
  const namespace = env.CRM_NAMESPACE || "package_c528e4__c";
  return {
    async meta(object) {
      const result=await fetchJson(`${base}/api/data/v1/namespaces/${namespace}/meta/objects/${object}`,
        {Authorization:await token(env)});
      return result.data??{};
    },
    async objectList() {
      const result=await fetchJson(`${base}/api/data/v1/namespaces/${namespace}/meta/objects`,
        {Authorization:await token(env)});
      return {code:result.code,data:result.data};
    },
    async query(object, options = {}) {
      const { select=fields[object], conditions=[], expression=conditions.map((_,i)=>i+1).join(" AND "), orderBy=[],
        offset=0, size=pageSize, count=false } = options;
      const body = {select,offset,page_size:size,need_total_count:count,query_deleted_record:false,use_page_token:false};
      if (conditions.length) body.filter={conditions,expression};
      if (orderBy.length) body.order_by=orderBy;
      const key = namespace+object+JSON.stringify(body);
      const cached = memo.get(key);
      if (!fresh && cached?.until > Date.now()) return cached.data;
      let response;
      for (let attempt=0; attempt<3; attempt++) {
        response=await fetchJson(`${base}/v1/data/namespaces/${namespace}/objects/${object}/records_query`,
          {Authorization:await token(env)},body);
        if (String(response.code)!=="k_op_ec_20003") break;
        await new Promise(resolve=>setTimeout(resolve,300*(attempt+1)));
      }
      if (String(response.code)!=="0") {
        const code = /^k_[a-z_0-9]+$/i.test(String(response.code)) ? String(response.code) : "";
        throw new AppError(`飞书 CRM 查询失败 (${object}${code ? " / "+code : ""})`,502);
      }
      const data={items:response.data?.items||[],total:response.data?.total_count??response.data?.total??null};
      if (!fresh) {
        if (memo.size>=80) memo.delete(memo.keys().next().value);
        memo.set(key,{data,until:Date.now()+45000});
      }
      return data;
    },
    async all(object, options={}) {
      const unique = new Map();
      for (let offset=0; ;offset+=pageSize) {
        const {items} = await this.query(object,{...options,size:pageSize,offset});
        for (const row of items) unique.set(reference(row._id),row);
        if (items.length < pageSize) return [...unique.values()];
      }
    },
    async related(object, field, ids, {lookup=true, select=fields[object], orderBy=[]}={}) {
      const groups = chunks([...new Set(ids.filter(Boolean))],22);
      const rows = await mapLimited(groups,4,group=>this.all(object,{
        select,orderBy,
        conditions:group.map(id=>condition(object,field,lookup?{_id:id}:id)),
        expression:group.map((_,i)=>i+1).join(" OR "),
      }));
      return [...new Map(rows.flat().map(row=>[reference(row._id),row])).values()];
    },
  };
}

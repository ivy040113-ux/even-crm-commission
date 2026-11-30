import assets from "site-assets";
import brandLogo from "../web/even-realities.png";
import brandIcon from "../web/even-realities-icon.png";
import { AppError, configured, currentMonth, makeCRM, monthCheck, monthFilter, relativeMonth } from "./crm.js";
import { all, configuredPeople, fxRows, getOrder, getOrders, one, orderInvoices, presetCoverage, receipts, rules, saveRule, staffRevision, staffRuleHistory } from "./finance.js";
import { batchDetail, listAdjustments, manualAdjustment } from "./settlements.js";
import { advance, listExceptions, overviewPreview, previewDetails, settlementPreview } from "./preview.js";
import { exportPeriod } from "./excel.js";
import { listAccruals } from "./accruals.js";

const json = (body,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"}});
const staticFiles={
  "/":{body:assets["index.html"],type:"text/html; charset=utf-8"},
  "/app.js":{body:assets["app.js"],type:"application/javascript; charset=utf-8"},
  "/styles.css":{body:assets["styles.css"],type:"text/css; charset=utf-8"},
  "/even-realities.png":{body:brandLogo,type:"image/png"},
  "/even-realities-icon.png":{body:brandIcon,type:"image/png"},
};

// Sites protects this deployment with owner-only access. The probe also works
// with a Sites service credential and never returns any CRM rows or counts.
async function readiness(env) {
  if (!env.DB) return json({ready:false,database:"unavailable"},503);
  try {
    const crm=makeCRM(env,{fresh:true});
    const [staff,orders]=await Promise.all([
      crm.query("sales_staff",{select:["_id"],size:1}),
      crm.query("order",{select:["_id"],size:1,conditions:monthFilter("created_time",currentMonth())}),
      one(env.DB,"SELECT count(staff_rev) AS count FROM preview_month"),
    ]);
    return json({ready:true,database:"ready",crm:"connected",has_staff:staff.items.length>0,has_current_orders:orders.items.length>0});
  } catch (error) {
    if (error instanceof AppError) return json({ready:false,error:error.message},error.status);
    console.error("CRM readiness check failed",error?.name);
    return json({ready:false,error:"站点连接检查失败"},503);
  }
}

async function get(crm,db,url,env) {
  const {pathname:path,searchParams:q}=url;
  const period=q.get("period")||currentMonth();
  const page=Math.max(1,Math.min(10000,Number.parseInt(q.get("page"),10)||1));
  if (path==="/api/health") return {ok:true,has_credentials:configured(env),source:"飞书 CRM API"};
  if (path==="/api/finance/meta") {
    const [staff,revision]=await Promise.all([configuredPeople(db),staffRevision(db)]);
    const current=currentMonth();
    return {current,periods:Array.from({length:24},(_,i)=>relativeMonth(current,-i)),staff,revision};
  }
  if (path==="/api/finance/overview") return overviewPreview(db,monthCheck(period));
  if (path==="/api/finance/accruals") {
    if (!q.has("period")) q.set("period",period);
    return listAccruals(crm,db,q);
  }
  if (path==="/api/finance/settlements") {
    if (!q.has("period")) q.set("period",period);
    return settlementPreview(db,q);
  }
  if (path==="/api/finance/preview/orders") return previewDetails(db,q);
  if (path==="/api/finance/settlements/export") return exportPeriod(db,period);
  if (/^\/api\/finance\/settlements\/\d+$/.test(path)) return batchDetail(db,Number(path.split("/").at(-1)));
  if (path==="/api/finance/orders"||path==="/api/finance/exceptions") {
    if (!q.has("period")) q.set("period",period);
    return path.endsWith("/exceptions")?listExceptions(db,q):getOrders(crm,db,q);
  }
  const invoice=path.match(/^\/api\/finance\/orders\/([^/]+)\/invoices$/);
  if (invoice) {
    const id=decodeURIComponent(invoice[1]);
    await getOrder(crm,db,id,{includeInvoices:false});
    return orderInvoices(crm,id);
  }
  const order=path.match(/^\/api\/finance\/orders\/([^/]+)$/);
  if (order) return getOrder(crm,db,decodeURIComponent(order[1]),{includeInvoices:q.get("invoices")!=="0"});
  if (path==="/api/finance/payments") return receipts(crm,db,"payments",page);
  if (path==="/api/finance/after-sales") return receipts(crm,db,"after-sales",page);
  if (path==="/api/finance/refunds") return listAdjustments(db);
  if (path==="/api/finance/rules/staff") {
    const data=await rules(crm,db);
    return {items:data.staffRules,directory:data.staff,revision:await staffRevision(db)};
  }
  if (path==="/api/finance/rules/staff/history") return staffRuleHistory(db,q.get("staff_id"));
  if (path==="/api/sku-rules") return {items:(await rules(crm,db)).skus};
  if (path==="/api/finance/fx") return {items:await fxRows(db,q.get("period"))};
  if (path==="/api/finance/audit") return {items:await all(db,"SELECT * FROM audit ORDER BY id DESC LIMIT 500")};
  throw new AppError("接口不存在",404);
}

async function post(crm,db,path,body,actor) {
  if (path==="/api/finance/preview/advance") return advance(crm,db,body.period,body.unassigned===true,body.orders);
  if (path==="/api/finance/preview/confirm"||/^\/api\/finance\/settlements\/(generate|step|\d+\/action)$/.test(path)) {
    throw new AppError("月度结算已改为自动计算，请刷新页面查看",410);
  }
  const review=path.match(/^\/api\/finance\/orders\/([^/]+)\/review$/);
  if (review) {
    const order_id=decodeURIComponent(review[1]);
    const {commissions}=await getOrder(crm,db,order_id,{includeInvoices:false,includeKitReviewData:true});
    return saveRule(db,crm,actor,"review",{...body,order_id},commissions[0].kit_check);
  }
  if (path==="/api/finance/refunds/manual") return manualAdjustment(crm,db,actor,body);
  if (path==="/api/finance/rules/staff") return saveRule(db,crm,actor,"staff",body);
  if (path==="/api/finance/rules/skus") return saveRule(db,crm,actor,"sku",body);
  if (path==="/api/finance/fx") return saveRule(db,crm,actor,"fx",body);
  throw new AppError("接口不存在",404);
}

export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    const {pathname:path}=url;
    if (request.method==="GET"&&path==="/healthz") {
      if (url.searchParams.get("check")==="accrual-proof") {
        try {
          const result=await listAccruals(makeCRM(env,{fresh:true}),env.DB,new URLSearchParams({period:currentMonth()}));
          return json({ready:true,period:result.period,total:result.total,pages:result.pages,rows:result.items.length,
            linked:result.items.filter(row=>row.store_name&&row.staff_name).length,
            computed:result.items.filter(row=>row.commission!==null).length,
            shipmentDates:result.items.filter(row=>row.shipped_at).length,
            issues:[...new Set(result.items.flatMap(row=>row.issues))]});
        } catch (error) { return json({ready:false,error:error instanceof AppError?error.message:"CI 计提核对失败"},502); }
      }
      if (url.searchParams.get("check")!=="staff") return readiness(env);
      try {
        return json({ready:true,staff:await presetCoverage(makeCRM(env,{fresh:true}),env.DB)});
      } catch (error) {
        return json({ready:false,error:error instanceof AppError?error.message:"暂无法核对 CRM 销售"},503);
      }
    }
    // The owner-only Sites service identity can prepare computed views without financial write access.
    if (request.method==="POST"&&path==="/preview-tick"&&!request.headers.has("Origin")) {
      try {
        const body=await request.json();
        return json(await advance(makeCRM(env,{fresh:true}),env.DB,body.period,body.unassigned===true,body.orders));
      } catch (error) {
        return json({error:error instanceof AppError?error.message:"预览暂时无法更新"},error.status||503);
      }
    }
    if (request.method==="GET"&&Object.hasOwn(staticFiles,path)) {
      const {body,type}=staticFiles[path];
      return new Response(body,{headers:{"Content-Type":type,"Cache-Control":"private, no-store",
        "X-Content-Type-Options":"nosniff",
        "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'"}});
    }
    if (!path.startsWith("/api/")) return json({error:"页面不存在"},404);
    const authenticated=request.headers.get("oai-authenticated-user-id");
    if (!authenticated) return json({error:"请通过 Sites 登录后访问"},401);
    const actor=request.headers.get("oai-authenticated-user-email")||authenticated;
    try {
      const mutating=request.method==="POST";
      const origin=request.headers.get("Origin");
      if (mutating&&origin&&origin!==url.origin) return json({error:"请求来源无效"},403);
      if (!env.DB) throw new AppError("站点云数据库尚未绑定",503);
      const crm=makeCRM(env,{fresh:path.endsWith("/generate")||path.endsWith("/action")||path.endsWith("/advance")||path.endsWith("/review")
        ||path.endsWith("/confirm")||(mutating&&path==="/api/finance/rules/staff")});
      if (!mutating&&request.method!=="GET") return json({error:"请求方法不可用"},405);
      const result=mutating
        ? await post(crm,env.DB,path,await request.json(),actor)
        : await get(crm,env.DB,url,env);
      return result instanceof Response?result:json(result);
    } catch (error) {
      if (error instanceof AppError) return json({error:error.message},error.status);
      if (error instanceof SyntaxError || error instanceof URIError) return json({error:"请求参数格式有误"},400);
      console.error("CRM commission request failed",error?.name);
      return json({error:"站点暂时无法处理请求，请稍后重试"},500);
    }
  },
};

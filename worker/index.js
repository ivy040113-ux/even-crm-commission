import assets from "site-assets";
import brandLogo from "../web/even-realities.png";
import brandIcon from "../web/even-realities-icon.png";
import { AppError, configured, currentMonth, makeCRM, monthCheck, monthFilter, relativeMonth } from "./crm.js";
import { configuredPeople, one, rules, saveRefundAlias, saveReview, saveSkuRule, saveStaffRule, staffRuleHistory } from "./rules.js";
import { commissionDetail, entriesForPeriod, listEntries, listExceptions, overview, periodSummary } from "./ledger.js";
import { historyPeriods, refreshPeriod } from "./refresh.js";
import { starterKitTemplates } from "./starter-kit.js";
import { accrualWorkbook } from "./excel.js";

const response = (data, status = 200) => Response.json(data, {status, headers: {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}});
const page = url => Math.max(1, Math.min(10000, Number.parseInt(url.searchParams.get("page"), 10) || 1));
const periodOf = url => {
  const value = url.searchParams.get("period") || currentMonth();
  monthCheck(value);
  return value;
};
const staticFiles = {
  "/": {body: assets["index.html"], type: "text/html; charset=utf-8"},
  "/app.js": {body: assets["app.js"], type: "application/javascript; charset=utf-8"},
  "/styles.css": {body: assets["styles.css"], type: "text/css; charset=utf-8"},
  "/even-realities.png": {body: brandLogo, type: "image/png"},
  "/even-realities-icon.png": {body: brandIcon, type: "image/png"},
  "/favicon.svg": {body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#176b5b"/><text x="16" y="23" text-anchor="middle" font-size="22" fill="white">E</text></svg>', type: "image/svg+xml"},
};
function serveAsset(path) {
  const file = staticFiles[path];
  if (!file) return response({error: "页面不存在"}, 404);
  return new Response(file.body, {headers: {"Content-Type": file.type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'"}});
}
async function readiness(env) {
  if (!env.DB) return response({ready: false, database: "unavailable"}, 503);
  try {
    const crm = makeCRM(env, {fresh: true});
    const [staff, orders] = await Promise.all([
      crm.query("sales_staff", {select: ["_id"], size: 1}),
      crm.query("order", {select: ["_id"], size: 1, conditions: monthFilter("created_time", currentMonth())}),
      one(env.DB, "SELECT COUNT(*) count FROM invoice_commission_entry"),
    ]);
    return response({ready: true, database: "ready", crm: "connected", has_staff: staff.items.length > 0, has_current_orders: orders.items.length > 0});
  } catch (error) {
    if (error instanceof AppError) return response({ready: false, error: error.message}, error.status);
    console.error("CRM readiness check failed", error?.name);
    return response({ready: false, error: "站点连接检查失败"}, 503);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    if (method === "GET" && path === "/healthz") return readiness(env);
    if (method === "GET" && Object.hasOwn(staticFiles, path)) return serveAsset(path);
    if (!path.startsWith("/api/")) return response({error: "页面不存在"}, 404);
    const authenticated = request.headers.get("oai-authenticated-user-id");
    if (!authenticated) return response({error: "请通过 Sites 登录后访问"}, 401);
    const user = request.headers.get("oai-authenticated-user-email") || authenticated;
    try {
      const mutating = method === "POST", origin = request.headers.get("Origin");
      if (mutating && origin && origin !== url.origin) return response({error: "请求来源无效"}, 403);
      if (!mutating && method !== "GET") return response({error: "请求方法不可用"}, 405);
      if (!env.DB) throw new AppError("站点云数据库尚未绑定", 503);
      const crm = makeCRM(env, {fresh: mutating});
      if (path === "/api/health" && method === "GET") return response({ok: true, has_credentials: configured(env), source: "飞书 CRM API", model: "invoice-accrual-only"});
      if (path === "/api/finance/meta" && method === "GET") {
        const current = currentMonth();
        const revision = await one(env.DB, "SELECT COALESCE(MAX(id),0) revision FROM audit");
        return response({current, revision: Number(revision?.revision || 0), periods: Array.from({length: 120}, (_, index) => relativeMonth(current, -index)),
          staff: await configuredPeople(crm, env.DB)});
      }
      if (path === "/api/finance/history" && method === "GET") return response(await historyPeriods(crm));
      if (path === "/api/finance/refresh" && method === "POST") {
        const body = await request.json(), period = body.period || currentMonth();
        return response(await refreshPeriod(crm, env.DB, period));
      }
      if (path === "/api/finance/overview" && method === "GET") {
        const period = periodOf(url), refreshed = await refreshPeriod(crm, env.DB, period);
        return response({...await overview(env.DB, period), refreshed});
      }
      if (path === "/api/finance/accruals" && method === "GET") {
        const period = periodOf(url), refreshed = await refreshPeriod(crm, env.DB, period);
        const result = await listEntries(env.DB, {period, staff_id: url.searchParams.get("staff_id") || "", kind: url.searchParams.get("kind") || "", page: page(url), size: 20});
        return response({...result, refreshed});
      }
      if (path.startsWith("/api/finance/commissions/") && method === "GET") {
        return response(await commissionDetail(env.DB, decodeURIComponent(path.slice("/api/finance/commissions/".length))));
      }
      if (path === "/api/finance/exceptions" && method === "GET") {
        const period = periodOf(url), refreshed = await refreshPeriod(crm, env.DB, period);
        const result = await listExceptions(env.DB, {period, type: url.searchParams.get("type") || "", q: url.searchParams.get("q")?.trim() || "", page: page(url), size: 30});
        return response({...result, refreshed});
      }
      if (path === "/api/finance/export" && method === "GET") {
        const period = periodOf(url);
        await refreshPeriod(crm, env.DB, period);
        const [entries, summary] = await Promise.all([entriesForPeriod(env.DB, period), periodSummary(env.DB, period)]);
        const workbook = accrualWorkbook(period, entries, summary);
        return new Response(workbook.buffer, {headers: {"Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(workbook.fileName)}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}});
      }
      if (path === "/api/finance/rules/staff" && method === "GET") {
        const data = await rules(crm, env.DB);
        return response({items: data.staffRules, directory: data.staff});
      }
      if (path === "/api/finance/rules/staff/history" && method === "GET") return response(await staffRuleHistory(env.DB, url.searchParams.get("staff_id")));
      if (path === "/api/sku-rules" && method === "GET") return response({items: (await rules(crm, env.DB)).skus});
      if (path === "/api/finance/rules/kits" && method === "GET") return response(starterKitTemplates());
      if (path === "/api/finance/rules/refund-aliases" && method === "GET") {
        const data = await rules(crm, env.DB);
        return response({items: Object.entries(data.refundAliases).flatMap(([refund_sku, values]) => values.map(crm_sku => ({refund_sku, crm_sku})))});
      }
      if (path === "/api/finance/audit" && method === "GET") {
        const rows = await env.DB.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 100").all();
        return response({items: rows.results});
      }

      const body = method === "POST" ? await request.json() : null;
      if (path === "/api/finance/rules/staff" && method === "POST") return response(await saveStaffRule(crm, env.DB, user, body));
      if (path === "/api/finance/rules/skus" && method === "POST") return response(await saveSkuRule(crm, env.DB, user, body));
      if (path === "/api/finance/rules/refund-aliases" && method === "POST") return response(await saveRefundAlias(env.DB, user, body));
      if (path.startsWith("/api/finance/orders/") && path.endsWith("/review") && method === "POST") {
        const orderId = decodeURIComponent(path.slice("/api/finance/orders/".length, -"/review".length));
        return response(await saveReview(env.DB, user, {...body, order_id: orderId}));
      }
      return response({error: "接口不存在或已随旧结算链路移除"}, 404);
    } catch (error) {
      if (error instanceof AppError) return response({error: error.message}, error.status);
      if (error instanceof SyntaxError || error instanceof URIError) return response({error: "请求参数格式有误"}, 400);
      console.error("CRM commission request failed", method, path, error?.name);
      return response({error: "系统处理失败，请稍后重试"}, 500);
    }
  },
};

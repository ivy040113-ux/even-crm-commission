import assets from "site-assets";
import brandLogo from "../web/even-realities.png";
import brandIcon from "../web/even-realities-icon.png";
import { AppError, configured, currentMonth, invoiceInfoObject, makeCRM, monthCheck, relativeMonth } from "./crm.js";
import { configuredPeople, one, rules, saveRefundAlias, saveReview, saveSkuRule, saveStaffRule, staffRuleHistory } from "./rules.js";
import { commissionDetail, entriesForPeriod, listCreditNotes, listEntries, listExceptions, monthlyTrend, overview } from "./ledger.js";
import { listAdminHistory, readListFilters, readListOption } from "./list-filters.js";
import { advanceFinanceSync, defaultPeriod, refreshInfo, refreshPeriod, requestMonth } from "./refresh.js";
import { monthQuotes, saveMonthQuotes } from "./fx.js";
import { KIT_POLICY, starterKitTemplates } from "./starter-kit.js";
import { accrualWorkbook } from "./excel.js";
import { listAccounts, login, logout, saveAccount, sessionAccount, sessionCookie, systemEvent } from "./accounts.js";
import { financeMcp } from "./finance-mcp.js";

const response = (data, status = 200, headers = {}) => Response.json(data, {status, headers: {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", ...headers}});
const page = url => Math.max(1, Math.min(10000, Number.parseInt(url.searchParams.get("page"), 10) || 1));
const periodOf = url => {
  const value = url.searchParams.get("period") || defaultPeriod();
  monthCheck(value);
  return value;
};
const staticFiles = {
  "/": {body: assets["index.html"], type: "text/html; charset=utf-8"},
  "/login": {body: assets["login.html"], type: "text/html; charset=utf-8"},
  "/login.js": {body: assets["login.js"], type: "application/javascript; charset=utf-8"},
  "/app.js": {body: assets["app.js"], type: "application/javascript; charset=utf-8"},
  "/list-filters.js": {body: assets["list-filters.js"], type: "application/javascript; charset=utf-8"},
  "/styles.css": {body: assets["styles.css"], type: "text/css; charset=utf-8"},
  "/even-realities.png": {body: brandLogo, type: "image/png"},
  "/even-realities-icon.png": {body: brandIcon, type: "image/png"},
  "/favicon.svg": {body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#171717"/><text x="16" y="23" text-anchor="middle" font-size="22" fill="white">E</text></svg>', type: "image/svg+xml"},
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
    const [staff, invoices] = await Promise.all([
      crm.query("sales_staff", {select: ["_id"], size: 1}),
      crm.query(invoiceInfoObject, {select: ["_id"], size: 1}),
      one(env.DB, "SELECT COUNT(*) count FROM invoice_refresh"),
    ]);
    return response({ready: true, database: "ready", crm: "connected", has_staff: staff.items.length > 0, has_invoices: invoices.items.length > 0});
  } catch (error) {
    if (error instanceof AppError) return response({ready: false, error: error.message}, error.status);
    console.error("CRM readiness check failed", error?.name);
    return response({ready: false, error: "站点连接检查失败"}, 503);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    if (path === "/mcp") return financeMcp(request, env);
    if (method === "GET" && path === "/healthz") return readiness(env);
    if (method === "GET" && path === "/") {
      try {
        return serveAsset(env.DB && await sessionAccount(env.DB, request) ? "/" : "/login");
      } catch {
        return response({error: "账号服务暂不可用，请稍后重试"}, 503);
      }
    }
    if (method === "GET" && Object.hasOwn(staticFiles, path)) return serveAsset(path);
    // This shared update operation is protected by the owner-only Sites dispatch boundary.
    // The platform validates service callers before forwarding the request.
    if (path === "/internal/finance-sync") {
      if (method !== "POST") return response({error: "请求方法不可用"}, 405);
      if (request.headers.has("Origin") || request.headers.get("Sec-Fetch-Site") === "cross-site") {
        return response({error: "请求来源无效"}, 403);
      }
      if (!env.DB) return response({error: "站点云数据库尚未绑定"}, 503);
      try {
        const urlPeriod = url.searchParams.get("initialize");
        const crm = makeCRM(env);
        let progress;
        if (urlPeriod) {
          if (![currentMonth(), defaultPeriod()].includes(urlPeriod)) throw new AppError("仅可初始化当前或上一个月份", 400);
          progress = await refreshPeriod(crm, env.DB, urlPeriod, true);
        } else progress = await advanceFinanceSync(crm, env.DB);
        if (progress.period) await systemEvent(env.DB, "scheduled_sync", null, progress.period, progress.phase || "complete");
        return response(progress);
      } catch (error) {
        console.error("Automatic finance sync failed", error instanceof AppError ? error.status : error?.name);
        await systemEvent(env.DB, "scheduled_sync", null, null, error instanceof AppError ? error.message : "error");
        return response({error: error instanceof AppError ? error.message : "自动更新失败，稍后重试"}, error instanceof AppError ? error.status : 500);
      }
    }
    if (!path.startsWith("/api/")) return response({error: "页面不存在"}, 404);
    let user = null;
    try {
      const mutating = method === "POST", origin = request.headers.get("Origin");
      if (mutating && origin && origin !== url.origin) return response({error: "请求来源无效"}, 403);
      if (!mutating && method !== "GET") return response({error: "请求方法不可用"}, 405);
      if (!env.DB) throw new AppError("站点云数据库尚未绑定", 503);
      if (path === "/api/auth/login" && mutating) {
        if (origin !== url.origin) return response({error: "请求来源无效"}, 403);
        const result = await login(env, request, await request.json());
        return response({user: result.user}, 200, {"Set-Cookie": result.cookie});
      }
      const account = await sessionAccount(env.DB, request);
      if (!account) return response({error: "请登录后访问"}, 401);
      user = account.email;
      if (path === "/api/auth/session" && method === "GET") return response({user: account});
      if (path === "/api/auth/logout" && mutating) {
        await logout(env.DB, request);
        return response({ok: true}, 200, {"Set-Cookie": sessionCookie()});
      }
      if ((path.startsWith("/api/admin/") || path === "/api/finance/audit") && account.role !== "admin") {
        return response({error: "需要全局管理员权限"}, 403);
      }
      if (path === "/api/admin/accounts") {
        if (method === "GET") return response({items: await listAccounts(env.DB)});
        return response(await saveAccount(env, user, await request.json()));
      }
      if ((path === "/api/admin/logs" || path === "/api/finance/audit") && method === "GET") {
        return response(await listAdminHistory(env.DB, path === "/api/finance/audit", page(url), readListFilters(url), readListOption(url)));
      }
      if (path === "/api/admin/month-end-quotes") {
        if (method === "GET") return response(await monthQuotes(env.DB, periodOf(url)));
        if (origin !== url.origin) throw new AppError("请求来源无效", 403);
        return response(await saveMonthQuotes(env.DB, user, await request.json()));
      }
      const crm = makeCRM(env, {fresh: mutating && path !== "/api/finance/refresh"});
      if (path === "/api/health" && method === "GET") return response({ok: true, has_credentials: configured(env), source: "飞书 CRM API", model: "invoice-accrual-only"});
      if (path === "/api/finance/meta" && method === "GET") {
        const current = currentMonth();
        const revision = await one(env.DB, "SELECT COALESCE(MAX(id),0) revision FROM audit");
        return response({current, default_period: defaultPeriod(), revision: Number(revision?.revision || 0),
          periods: Array.from({length: 120}, (_, index) => relativeMonth(current, -index)), staff: await configuredPeople(crm, env.DB)});
      }
      if (path === "/api/finance/status" && method === "GET") {
        const period = periodOf(url), progress = await refreshInfo(env.DB, period);
        if (ctx && progress.stale && !progress.busy && period <= currentMonth()) {
          await requestMonth(env.DB, period);
          ctx.waitUntil(refreshPeriod(crm, env.DB, period).catch(async error => {
            console.error("Background finance sync failed", period, error instanceof AppError ? error.status : error?.name);
            await systemEvent(env.DB, "background_sync", user, period, error instanceof AppError ? error.message : "error");
          }));
        }
        return response(progress);
      }
      if (path === "/api/finance/refresh" && method === "POST") {
        const body = await request.json();
        const refreshCRM = body.force === true ? makeCRM(env, {fresh: true}) : crm;
        const progress = await refreshPeriod(refreshCRM, env.DB, body.period || defaultPeriod(), body.force === true);
        if (body.force === true) await systemEvent(env.DB, "manual_sync", user, progress.period, progress.phase || "complete");
        return response(progress);
      }
      if (path === "/api/finance/overview" && method === "GET") {
        const period = periodOf(url), refreshed = await refreshInfo(env.DB, period);
        return response({...await overview(env.DB, period), refreshed});
      }
      if (path === "/api/finance/trend" && method === "GET") {
        return response({months: await monthlyTrend(env.DB, periodOf(url))});
      }
      if (path === "/api/finance/accruals" && method === "GET") {
        const period = periodOf(url), q = url.searchParams, option = readListOption(url);
        const result = await listEntries(env.DB, {period, staff_id: q.get("staff_id") || "", kind: q.get("kind") || "",
          status: q.get("status") || "", q: q.get("q")?.trim() || "", filters: readListFilters(url), option, page: page(url), size: 20});
        return response(option ? result : {...result, refreshed: await refreshInfo(env.DB, period)});
      }
      if (path === "/api/finance/credit-notes" && method === "GET") {
        const period = periodOf(url), option = readListOption(url);
        const result = await listCreditNotes(env.DB, {period, q: url.searchParams.get("q")?.trim() || "",
          filters: readListFilters(url), option, page: page(url)});
        return response(option ? result : {...result, refreshed: await refreshInfo(env.DB, period)});
      }
      if (path.startsWith("/api/finance/commissions/") && method === "GET") {
        return response(await commissionDetail(env.DB, decodeURIComponent(path.slice("/api/finance/commissions/".length))));
      }
      if (path === "/api/finance/exceptions" && method === "GET") {
        const period = periodOf(url), option = readListOption(url);
        const result = await listExceptions(env.DB, {period, type: url.searchParams.get("type") || "", q: url.searchParams.get("q")?.trim() || "",
          filters: readListFilters(url), option, page: page(url), size: 30});
        return response(option ? result : {...result, refreshed: await refreshInfo(env.DB, period)});
      }
      if (path === "/api/finance/export" && method === "GET") {
        const period = periodOf(url);
        const status = await refreshInfo(env.DB, period);
        if (status.invoice_scope_stale) throw new AppError("本月正在补拉发票，请稍后导出", 409);
        if (!status.ready || status.settlement_stale) throw new AppError("本月结算币种正在重算，请稍后导出", 409);
        const [entries, summary] = await Promise.all([entriesForPeriod(env.DB, period), overview(env.DB, period)]);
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
      const body = method === "POST" ? await request.json() : null;
      if (path === "/api/finance/rules/staff" && method === "POST") return response(await saveStaffRule(crm, env.DB, user, body));
      if (path === "/api/finance/rules/skus" && method === "POST") return response(await saveSkuRule(crm, env.DB, user, body));
      if (path === "/api/finance/rules/refund-aliases" && method === "POST") return response(await saveRefundAlias(env.DB, user, body));
      if (path.startsWith("/api/finance/orders/") && path.endsWith("/review") && method === "POST") {
        const orderId = decodeURIComponent(path.slice("/api/finance/orders/".length, -"/review".length));
        const entry = await one(env.DB, `SELECT data FROM invoice_commission_entry
          WHERE entry_id=? AND order_id=? AND entry_kind='ci' AND issues LIKE '%首包配置待复核%'`, String(body.entry_id || ""), orderId);
        const detail = entry ? JSON.parse(entry.data) : null;
        if (detail?.kit_policy !== KIT_POLICY) throw new AppError("请等月份自动更新完成后再复核首包", 409);
        return response(await saveReview(env.DB, user, {...body, order_id: orderId, kit_check: detail.kit_check}));
      }
      return response({error: "接口不存在或已随旧结算链路移除"}, 404);
    } catch (error) {
      if (error instanceof AppError) {
        if (error.status >= 500 && env.DB) await systemEvent(env.DB, "request_error", user, path, error.message);
        return response({error: error.message}, error.status);
      }
      if (error instanceof SyntaxError || error instanceof URIError) return response({error: "请求参数格式有误"}, 400);
      console.error("CRM commission request failed", method, path, error?.name);
      if (env.DB) await systemEvent(env.DB, "request_error", user, path, "error");
      return response({error: "系统处理失败，请稍后重试"}, 500);
    }
  },
};

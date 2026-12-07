import { AppError, condition, dateMs, makeCRM, number, reference, references } from "./crm.js";
import { ciEntriesForOrders } from "./ledger.js";
import { matchRefund } from "./refunds.js";
import { isPrismProduct } from "./commission-engine.js";
import { sourceEntry } from "./fx.js";
import { one, refundSkuAliases } from "./rules.js";

const tool = {
  name: "lookup_credit_note",
  description: "按完整信用单号实时查询飞书 CRM，返回信用单、退款明细和已保存原佣金计提的逐行匹配结果。匹配结果仅用于核对。",
  inputSchema: {
    type: "object",
    properties: {credit_note_no: {type: "string", minLength: 1, maxLength: 128}},
    required: ["credit_note_no"],
    additionalProperties: false,
  },
  annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: true},
};

async function lookup(crm, db, creditNoteNo) {
  const {items} = await crm.query("credit_note", {
    conditions: [condition("credit_note", "cn_no", creditNoteNo)], size: 2,
  });
  if (!items.length) return {status: "not_found"};
  if (items.length > 1) return {status: "ambiguous_credit_note"};
  const [note] = items;
  const noteId = reference(note._id);
  if (!noteId || note.cn_no !== creditNoteNo) throw new AppError("CRM 返回的记录无法与信用单号核对", 502);
  const orderIds = references(note.order_no);
  const details = await crm.related("refund_details", "lookup_1e244ada11f", [noteId]);
  const credit_note = {credit_note_no: note.cn_no, status: note.status, currency: note.currency_code,
    amount: number(note.amount), created_at: dateMs(note._createdAt), updated_at: dateMs(note._updatedAt), order_ids: orderIds};
  const result = {status: "found", credit_note, refund_details: [], match_status: "no_refund_details"};
  if (!details.length) return result;
  const [entries, refundAliases] = await Promise.all([ciEntriesForOrders(db, orderIds, {savedOnly: true}), refundSkuAliases(db)]);
  const occurredAt = credit_note.created_at;
  const eligibleEntries = entries.map(sourceEntry).filter(entry => !entry.issues.length && entry.commission_amount != null &&
    occurredAt && entry.occurred_at > 0 && entry.occurred_at <= occurredAt &&
    entry.data.shipped_at > 0 && entry.data.shipped_at <= occurredAt);
  result.refund_details = details.map(detail => {
    const order_id = reference(detail.order_no);
    const row = {order_id, sku: detail.sku, description: detail.description, quantity: number(detail.qty),
      unit_price: number(detail.unit_price), refund_amount: number(detail.refund_amount)};
    const sku = String(detail.sku || "").trim().toUpperCase();
    if (["SHIPPING", "VAT", "TAX"].includes(sku) || isPrismProduct(sku, detail.description)) {
      return {...row, match: {status: "excluded"}};
    }
    if (!order_id || !orderIds.includes(order_id)) return {...row, match: {status: "unmatched", reason: "退款行订单与信用单无法核对"}};
    if (sku === "ADJUSTMENT") return {...row, match: {status: "review_required", reason: "价格调整需复核原计提"}};
    const lines = eligibleEntries.filter(entry => entry.order_id === order_id)
      .flatMap(entry => (entry.data.lines || []).map(line => ({entry, line})));
    const {candidate, method, issue} = matchRefund(detail, lines, refundAliases);
    if (!candidate) return {...row, match: {status: "unmatched", reason: issue}};
    const {entry, line} = candidate;
    if (!line.included) return {...row, match: {status: "excluded"}};
    if (String(note.currency_code || "").trim().toUpperCase() !== entry.currency) {
      return {...row, match: {status: "review_required", reason: "退款币种与原计提发票币种不一致"}};
    }
    return {...row, match: {status: "matched", method, commission_id: entry.commission_id,
      accrual_entry_id: entry.entry_id, invoice_no: entry.ci_no, period: entry.period, original_sku: line.sku}};
  });
  const applicable = result.refund_details.filter(row => row.match.status !== "excluded");
  const matched = applicable.filter(row => row.match.status === "matched").length;
  result.match_status = !applicable.length ? "excluded" : !matched ? "unmatched" : matched === applicable.length ? "matched" : "partial";
  return result;
}

export async function financeMcp(request, env) {
  const headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"};
  if (request.method !== "POST") return new Response(null, {status: 405, headers: {...headers, Allow: "POST"}});
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, {status: 403, headers});
  let message;
  try { message = await request.json(); } catch { /* Handled by JSON-RPC validation below. */ }
  const id = typeof message?.id === "string" || typeof message?.id === "number" ? message.id : null;
  const reply = (payload, status = 200) => Response.json({jsonrpc: "2.0", id, ...payload}, {status, headers});
  const error = (code, message, status) => reply({error: {code, message}}, status);
  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return error(-32600, "无效请求", 400);
  if (message.method === "server/discover") return reply({result: {supportedVersions: ["2026-07-28"], capabilities: {tools: {}}}});
  if (message.method === "tools/list") return reply({result: {tools: [tool]}});
  if (message.method !== "tools/call") return error(-32601, "未知方法", 404);

  // Sites supplies verified identity on MCP calls. A service token carries no caller identity.
  const email = request.headers.get("oai-authenticated-user-email")?.trim().toLowerCase();
  if (!request.headers.get("oai-authenticated-user-id")?.trim() || !email) return error(-32001, "请登录后查询", 401);
  try {
    if (!env.DB) return error(-32003, "账号服务暂不可用", 503);
    const account = await one(env.DB, "SELECT role FROM app_account WHERE email=? AND enabled=1", email);
    if (!["finance", "admin"].includes(account?.role)) return error(-32002, "需要财务权限", 403);
    const args = message.params?.arguments;
    const creditNoteNo = typeof args?.credit_note_no === "string" ? args.credit_note_no.trim() : "";
    if (message.params?.name !== tool.name || Object.keys(args || {}).length !== 1 ||
        !creditNoteNo || creditNoteNo.length > 128 || /[\x00-\x1f\x7f]/.test(creditNoteNo)) {
      return error(-32602, "请输入完整信用单号", 400);
    }
    const result = await lookup(makeCRM(env, {fresh: true}), env.DB, creditNoteNo);
    return reply({result: {content: [{type: "text", text: JSON.stringify(result)}], structuredContent: result}});
  } catch (failure) {
    const message = failure instanceof AppError ? failure.message : "查询暂不可用，请稍后重试";
    return reply({result: {isError: true, content: [{type: "text", text: message}]}});
  }
}

import { AppError, makeCRM, monthFilter } from "./crm.js";

const digest = "a17e3c6ef0871cf31976bf7a7794ba909f2ff69be4162945ff3b8c2b492fef2d";
const expiresAt = 1796291954544;
const period = "2026-10";
const candidates = ["invoice_info", "invoice", "invoiceinfo", "order_invoice", "invoice_information"];
const fieldOptions = {
  invoice: ["name", "invoice_no", "order", "order_no", "customer", "type", "status", "invoice_date", "currency", "currency_code", "subtotal_amount", "total_amount", "fulfillment", "fulfillment_line", "commercial_invoice"],
  order: ["currency", "currency_code", "order_currency", "currency_type"],
  order_fulfillment_line: ["order", "order_detail", "order_line", "invoice", "invoice_info", "commercial_invoice", "fulfilled_at", "fulfilled_quantity", "sku", "quantity", "amount", "unit_price", "discount", "currency"],
};

async function authorized(request) {
  const value = request.headers.get("X-Invoice-Check") || "";
  if (request.method !== "GET" || Date.now() >= expiresAt || !/^[a-f0-9]{64}$/.test(value)) return false;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const actual = [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  let difference = 0;
  for (let index = 0; index < digest.length; index++) difference |= digest.charCodeAt(index) ^ actual.charCodeAt(index);
  return difference === 0;
}

function schema(rows) {
  return [...new Set(rows.flatMap(row => Object.keys(row)))].filter(key => /^\w{1,100}$/.test(key)).sort();
}

export async function invoiceInfoProbe(request, env, respond) {
  if (!await authorized(request)) return respond({error: "页面不存在"}, 404);
  const crm = makeCRM(env, {fresh: true}), params = new URL(request.url).searchParams;
  const target = params.get("object");
  async function inspect(object, options) {
    try { return await crm.query(object, {size: 4, cacheMs: 0, ...options}); }
    catch (error) {
      const code = error instanceof AppError ? error.message.match(/k_[a-z0-9_]+/i)?.[0] : null;
      return {error: code || "upstream_unavailable"};
    }
  }
  if (!target) {
    const results = await Promise.all(candidates.map(async object => {
      const recent = await inspect(object, {select: ["_id", "_createdAt"], count: true, conditions: monthFilter("_createdAt", period, object)});
      return recent.error ? {object, error: recent.error} : {object, total: recent.total, sampled: recent.items.length};
    }));
    return respond({results});
  }
  if (!candidates.includes(target) && !["order", "order_fulfillment_line", "invoice_item", "invoice_info_item", "invoice_line", "invoice_detail", "invoice_details"].includes(target))
    return respond({error: "unsupported"}, 400);
  const names = fieldOptions[target] || fieldOptions.invoice;
  const result = await inspect(target, {select: ["_id", "_createdAt", ...names], count: true});
  const broad = await inspect(target, {select: [], count: true});
  const bare = !broad.error ? broad : await inspect(target, {select: ["_id"], count: true});
  return respond({target, named: result.error || schema(result.items), broad: broad.error || schema(broad.items),
    total: bare.total ?? null, availability: bare.error || (bare.items.length > 0 ? "has_rows" : "empty")});
}

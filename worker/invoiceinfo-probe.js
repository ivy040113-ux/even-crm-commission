import { AppError, chinaDate, condition, dateMs, makeCRM, monthFilter, number, reference } from "./crm.js";

const digest = "a17e3c6ef0871cf31976bf7a7794ba909f2ff69be4162945ff3b8c2b492fef2d";
const expiresAt = 1796291954544;
const period = "2026-10";
const candidates = ["invoice_details", "invoice_info", "invoice", "invoiceinfo", "order_invoice", "invoice_information", "invoice__c", "invoice_info__c", "order_invoice_info"];
const fieldOptions = {
  invoice: ["name", "invoice_no", "invoice_id", "order", "order_no", "order_name", "customer", "type", "status", "invoice_date", "created_time", "currency", "currency_code", "subtotal_amount", "total_amount", "fulfillment", "fulfillment_line", "commercial_invoice", "after_sales_order"],
  order: ["currency", "currency_code", "order_currency", "currency_type"],
  order_fulfillment_line: ["order", "order_detail", "order_line", "invoice", "invoice_info", "invoice_details", "commercial_invoice", "fulfilled_at", "fulfilled_quantity", "sku", "quantity", "amount", "unit_price", "discount", "currency"],
  order_details: ["order", "lineitem_sku", "lineitem_quantity", "lineitem_price", "lineitem_discount", "lineitem_amount", "unit_price", "discount", "amount", "currency", "invoice_details"],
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

const label = value => typeof value === "string" ? value : value?.en_US || value?.zh_CN || value?.find?.(x => x?.text)?.text || "";
const useful = /order|fulfil|invoice|currency|price|amount|discount|quant|status|customer|type|date|sku|发货|订单|发票|明细|币种|金额/i;
function shapeMeta(data) {
  return (data.fields || []).filter(field => useful.test(field.apiName + " " + label(field.label))).slice(0, 80).map(field => {
    const settings = field.type?.settings || {};
    const options = (settings.optionList || []).slice(0, 25).map(x => [x.apiName, label(x.label)]);
    return {key: field.apiName, label: label(field.label), type: field.type?.name,
      links: Object.fromEntries(Object.entries(settings).filter(([key, value]) => /object|lookup|field|relation/i.test(key) && typeof value === "string" && value.length < 110)),
      ...(options.length ? {options} : {})};
  });
}

async function exportComparison(crm, request, object, offset) {
  const payment = object === "payment_invoice";
  const idField = payment ? "pi_no" : "ci_no";
  const filters = monthFilter("invoice_date", period, object);
  const {items, total} = await crm.query(object, {conditions: filters, select: ["_id", idField, "order", "type", "status", "currency", "subtotal_amount"],
    orderBy: [{field: "invoice_date", direction: "asc"}, {field: "_id", direction: "asc"}], offset, size: payment ? 12 : 24, count: true, cacheMs: 0});
  const orderTotal = await crm.query(object, {conditions: [...filters, condition(object, "type", "order")], select: ["_id"], size: 1, count: true});
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(request.headers.get("X-Invoice-Check")), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const signatures = await Promise.all(items.filter(row => row[idField]).map(async row => {
    const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(String(row[idField]).trim().toUpperCase()));
    return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2,"0")).join("");
  }));
  const summary = {object, offset, octoberTotal: total, octoberOrderTotal: orderTotal.total, sampled: items.length, signatures};
  if (payment) return summary;
  const linked = await crm.related("commercial_invoice_item", "commercial_invoice", items.map(row => reference(row._id)));
  const [orders, originals, shipments] = await Promise.all([
    crm.related("order", "_id", items.map(row => reference(row.order)), {lookup: false, select: ["_id", "customer"]}),
    crm.related("order_details", "_id", linked.map(row => reference(row.order_detail)), {lookup: false}),
    crm.related("order_fulfillment_line", "_id", linked.map(row => reference(row.fulfillment_line)), {lookup: false}),
  ]);
  const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
  const orderMap = byId(orders), originalMap = byId(originals), shipmentMap = byId(shipments), seen = new Set();
  const linkStats = {orders: 0, invoicesWithItems: 0, invoicesComplete: 0, duplicateFulfillmentRows: 0, noCurrency: 0};
  for (const ci of items) {
    const orderId = reference(ci.order), ciId = reference(ci._id);
    const lines = linked.filter(row => reference(row.commercial_invoice) === ciId);
    if (orderMap.has(orderId)) linkStats.orders++;
    if (!/^[A-Z]{3}$/.test(String(ci.currency || "").trim().toUpperCase())) linkStats.noCurrency++;
    if (!lines.length) continue;
    linkStats.invoicesWithItems++;
    let valid = orderMap.has(orderId);
    for (const line of lines) {
      const original = originalMap.get(reference(line.order_detail));
      const shipmentId = reference(line.fulfillment_line), shipment = shipmentMap.get(shipmentId);
      if (shipmentId && seen.has(shipmentId)) { linkStats.duplicateFulfillmentRows++; valid = false; }
      if (shipmentId) seen.add(shipmentId);
      if (reference(original?.order) !== orderId || !original?.lineitem_sku || !dateMs(shipment?.fulfilled_at)
        || number(shipment?.fulfilled_quantity) < number(line.quantity) || reference(shipment?.commercial_invoice) !== ciId
        || number(line.amount) === null) valid = false;
    }
    if (valid) linkStats.invoicesComplete++;
  }
  return {...summary, linkStats};
}

export async function invoiceInfoProbe(request, env, respond) {
  if (!await authorized(request)) return respond({error: "页面不存在"}, 404);
  const crm = makeCRM(env, {fresh: true}), params = new URL(request.url).searchParams;
  const target = params.get("object");
  if (params.get("mode") === "export" && ["commercial_invoice", "payment_invoice"].includes(target)) {
    const offset = Number(params.get("offset") || "0");
    if (![0, 600, 1200, 1800].includes(offset)) return respond({error: "unsupported"}, 400);
    try { return respond(await exportComparison(crm, request, target, offset)); }
    catch (error) { return respond({object: target, error: error instanceof AppError ? error.message.match(/k_[a-z0-9_]+/i)?.[0] || "upstream_unavailable" : "validation_failed"}); }
  }
  async function inspect(object, options) {
    try { return await crm.query(object, {size: 4, cacheMs: 0, ...options}); }
    catch (error) {
      const code = error instanceof AppError ? error.message.match(/k_[a-z0-9_]+/i)?.[0] : null;
      return {error: code || "upstream_unavailable"};
    }
  }
  if (params.get("mode") === "objects") {
    const {code, data} = await crm.objectList();
    const entries = Array.isArray(data) ? data : Object.values(data || {}).find(Array.isArray) || [];
    const found = entries.flatMap(row => {
      const key = row.apiName || row.api_name || row.objectAPIName || row.apiAlias;
      const name = label(row.label);
      return key && /invoice|fulfil|shipment|发票|发货/i.test(key + " " + name) ? [[key, name]] : [];
    });
    return respond({code, found: found.slice(0, 70), objectCount: entries.length});
  }
  if (params.get("mode") === "metadata" && /^\w{1,95}$/.test(target || "")) {
    return respond({target, fields: shapeMeta(await crm.meta(target))});
  }
  if (!target) {
    const results = [];
    for (let offset = 0; offset < candidates.length; offset += 3) results.push(...await Promise.all(candidates.slice(offset, offset + 3).map(async object => {
      const overall = await inspect(object, {select: ["_id"], count: true});
      return overall.error ? {object, error: overall.error} : {object, total: overall.total, sampled: overall.items.length};
    })));
    return respond({results});
  }
  if (!candidates.includes(target) && !["order", "order_details", "order_fulfillment_line", "invoice_item", "invoice_info_item", "invoice_line", "invoice_detail", "invoice_details_item", "invoice_details_line"].includes(target))
    return respond({error: "unsupported"}, 400);
  const names = fieldOptions[target] || fieldOptions.invoice;
  if (params.get("mode") === "fields") {
    const result = {};
    for (let offset = 0; offset < names.length; offset += 3) await Promise.all(names.slice(offset, offset + 3).map(async field => {
      const res = await inspect(target, {select: ["_id", field]});
      if (!res.error) result[field] = {present: res.items.filter(row => row[field] != null && row[field] !== "").length,
        shape: [...new Set(res.items.filter(row => row[field] != null).map(row => Array.isArray(row[field]) ? "array" : typeof row[field]))]};
    }));
    return respond({target, result});
  }
  if (params.get("mode") === "dates" && candidates.includes(target)) {
    const dates = {};
    for (const col of ["_createdAt", "invoice_date", "created_time"]) {
      const ordered = [{field: col, direction: "desc"}];
      const last = await inspect(target, {select: ["_id", col], orderBy: ordered, size: 1});
      if (last.error) { dates[col] = last.error; continue; }
      const recent = await inspect(target, {select: ["_id"], count: true, size: 1, conditions: monthFilter(col, period, target)});
      const stamp = dateMs(last.items[0]?.[col]);
      dates[col] = {latestMonth: stamp ? chinaDate(stamp).slice(0, 7) : null, october: recent.total ?? recent.error ?? null};
    }
    return respond({target, dates});
  }
  const result = await inspect(target, {select: ["_id", "_createdAt", ...names], count: true});
  const broad = await inspect(target, {select: [], count: true});
  const bare = !broad.error ? broad : await inspect(target, {select: ["_id"], count: true});
  return respond({target, named: result.error || schema(result.items), broad: broad.error || schema(broad.items),
    total: bare.total ?? null, availability: bare.error || (bare.items.length > 0 ? "has_rows" : "empty")});
}

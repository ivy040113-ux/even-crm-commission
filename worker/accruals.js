import { chinaDate, condition, dateMs, invoiceInfoObject, monthFilter, number, reference, references } from "./crm.js";
import { calculateCommissionTerms, isCommissionableLine, isPrismProduct, isValidCommissionOrder, orderKindFor, ruleAtOrderDate } from "./commission-engine.js";
import { sourceEntry } from "./fx.js";
import { checkStarterKit, KIT_POLICY, starterKitReviewApproved } from "./starter-kit.js";
import { classify, orderRuleSnapshots, reviewsForOrders, round, rules, saveOrderRuleSnapshots } from "./rules.js";
import { ciEntriesForOrders } from "./ledger.js";

const cancelled = new Set(["option_22aeac6ec92", "cancelled", "canceled"]);
const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
const ids = values => [...new Set(values.filter(Boolean))];
const skuOf = row => String(row?.lineitem_sku || "").trim();
const active = ci => ci.type === "order" && !!dateMs(ci.invoice_date) && !cancelled.has(ci.status);
const ordering = [{field: "invoice_date", direction: "asc"}, {field: "_id", direction: "asc"}];

function groupByReference(rows, field) {
  const result = new Map();
  for (const row of rows) {
    const key = reference(row[field]);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
  }
  return result;
}

export async function invoicePage(crm, period, offset, size) {
  const conditions = [...monthFilter("invoice_date", period, invoiceInfoObject), condition(invoiceInfoObject, "type", "order")];
  return crm.query(invoiceInfoObject, {conditions, orderBy: ordering, offset, size, cacheMs: 0});
}

function shipmentLines(ci, items, originals, shipments, rule, orderKind) {
  const rows = items.map(item => {
    const original = originals.get(reference(item.order_detail));
    const fulfillment = shipments.get(reference(item.fulfillment_line));
    const owner = reference(fulfillment?.commercial_invoice);
    const shippedOrder = reference(fulfillment?.order), shippedOrderLine = reference(fulfillment?.order_detail);
    const shipped = number(fulfillment?.fulfilled_quantity);
    const sku = skuOf(original), product = classify(sku, rule);
    const prism = isPrismProduct(sku, original?.lineitem_title);
    const included = !prism && isCommissionableLine(orderKind, sku, product);
    return {
      ci_item_id: reference(item._id), order_line_id: reference(item.order_detail), fulfillment_line_id: reference(item.fulfillment_line),
      sku, title: original?.lineitem_title, qty: number(item.quantity), order_qty: number(original?.lineitem_quantity), amount: number(item.amount),
      price: number(item.unit_price), discount: number(item.discount), shipped_at: dateMs(fulfillment?.fulfilled_at),
      included, prism, reason: prism ? "Prism 不计佣" : included ? (orderKind === "first" ? "首包计佣商品" : "Reorder 商品净额")
        : !sku || (orderKind === "first" && !product) ? "SKU 待核对" : "该商品不计佣",
      linked: !!original && reference(original.order) === reference(ci.order), known: !!product,
      shipmentConflict: !!(owner && owner !== reference(ci._id))
        || !!(shippedOrder && shippedOrder !== reference(ci.order))
        || !!(shippedOrderLine && shippedOrderLine !== reference(item.order_detail))
        || (shipped !== null && number(item.quantity) > shipped),
      verifiedShipment: !!owner && shipped > 0 && (!fulfillment.status || fulfillment.status === "successful"),
    };
  });
  const checked = rows.filter(line => !line.prism);
  const issues = [];
  if (!rows.length) issues.push("CI 缺少商品明细");
  if (checked.some(line => !line.linked || !line.sku)) issues.push("商品明细缺原订单行或 SKU");
  if (checked.some(line => !line.ci_item_id || !(line.qty > 0) || line.amount === null || line.amount < 0)) issues.push("发货数量或折后金额待核对");
  if (checked.some(line => line.shipmentConflict)) issues.push("发货行的归属或数量与 CI 不符");
  if (checked.some(line => !line.shipped_at || !line.verifiedShipment)) issues.push("CI 商品尚未发货或发货记录不完整");
  const keys = checked.map(line => line.fulfillment_line_id).filter(Boolean);
  if (new Set(keys).size !== keys.length) issues.push("CI 有重复发货行");
  if (orderKind === "first" && checked.some(line => !line.known && line.sku)) issues.push("存在未归类 SKU");
  const subtotal = number(ci.subtotal_amount);
  // The invoice subtotal includes Prism. It is comparable only when those amounts are available.
  const comparable = !rows.some(line => line.prism && (line.amount === null || line.amount < 0));
  if (checked.length && (subtotal === null || (comparable && Math.abs(round(rows.reduce((sum, row) => sum + (row.amount ?? 0), 0)) - subtotal) > .02))) {
    issues.push("CI 明细金额与商品小计不符");
  }
  const shipmentDates = checked.map(line => line.shipped_at).filter(Boolean);
  return {rows, issues, prismOnly: rows.length > 0 && !checked.length, shippedAt: shipmentDates.length ? Math.max(...shipmentDates) : null};
}

export async function calculateAccruals(crm, db, input) {
  const cis = input.filter(active);
  if (!cis.length) return [];
  const sourceOrderIds = ids(cis.map(ci => reference(ci.order)));
  const [orderRows, rule, initialStores, priorEntries] = await Promise.all([
    crm.related("order", "_id", sourceOrderIds, {lookup: false}), rules(crm, db),
    crm.related("customer", "_id", ids(cis.flatMap(ci => references(ci.customer))), {lookup: false}),
    ciEntriesForOrders(db, sourceOrderIds),
  ]);
  const sourceOrders = byId(orderRows), customerRows = byId(initialStores);
  const historical = new Map(priorEntries.map(sourceEntry).filter(row => !row.issues.length && row.data.attribution === "ci_store").map(row => [row.ci_id, row]));
  const scoped = cis.filter(ci => {
    const order = sourceOrders.get(reference(ci.order));
    if (order && !isValidCommissionOrder(order)) return false;
    const storeIds = ids(references(ci.customer));
    const store = storeIds.length === 1 ? customerRows.get(storeIds[0]) : null;
    const sellers = ids(references(store?.sales_consultant));
    const staffId = historical.get(reference(ci._id))?.staff_id || (sellers.length === 1 ? sellers[0] : null);
    return !staffId || rule.staffVersions.has(staffId);
  });
  if (!scoped.length) return [];
  const scopedOrderIds = ids(scoped.map(ci => reference(ci.order)));
  const customers = ids(scopedOrderIds.map(id => sourceOrders.get(id)).filter(isValidCommissionOrder).map(row => reference(row.customer)));
  const [history, primaryItems, orderLines, reviews, snapshots] = await Promise.all([
    crm.related("order", "customer", customers, {select: ["_id", "customer", "order_type", "created_time"]}),
    crm.related("commercial_invoice_item", "commercial_invoice", scoped.map(ci => reference(ci._id))),
    crm.related("order_details", "order", scopedOrderIds), reviewsForOrders(db, scopedOrderIds), orderRuleSnapshots(db, scopedOrderIds),
  ]);
  const firstByCustomer = new Map();
  for (const order of history.filter(row => isValidCommissionOrder(row) && dateMs(row.created_time)).sort((a, b) =>
    dateMs(a.created_time) - dateMs(b.created_time) || reference(a._id).localeCompare(reference(b._id), "en", {numeric: true}))) {
    const customerId = reference(order.customer);
    if (!firstByCustomer.has(customerId)) firstByCustomer.set(customerId, reference(order._id));
  }
  const firstIds = scopedOrderIds.filter(id => {
    const order = sourceOrders.get(id);
    return firstByCustomer.get(reference(order?.customer)) === id;
  });
  const scopedIds = new Set(scoped.map(ci => reference(ci._id)));
  const [siblings, primaryShipments] = await Promise.all([
    crm.related(invoiceInfoObject, "order", firstIds),
    crm.related("order_fulfillment_line", "_id", ids(primaryItems.map(row => reference(row.fulfillment_line))), {lookup: false}),
  ]);
  const extra = siblings.filter(ci => active(ci) && !scopedIds.has(reference(ci._id)));
  const [extraStores, extraItems] = await Promise.all([
    crm.related("customer", "_id", ids(extra.flatMap(ci => references(ci.customer))).filter(id => !customerRows.has(id)), {lookup: false}),
    crm.related("commercial_invoice_item", "commercial_invoice", extra.map(ci => reference(ci._id))),
  ]);
  const fulfillments = byId(primaryShipments);
  const extraShipments = await crm.related("order_fulfillment_line", "_id",
    ids(extraItems.map(row => reference(row.fulfillment_line))).filter(id => !fulfillments.has(id)), {lookup: false});
  for (const row of extraStores) customerRows.set(reference(row._id), row);
  for (const row of extraShipments) fulfillments.set(reference(row._id), row);
  const allCIs = [...scoped, ...extra], originalLines = byId(orderLines);
  const itemsByCI = groupByReference([...primaryItems, ...extraItems], "commercial_invoice"), linesByOrder = groupByReference(orderLines, "order");
  const calculated = [];
  for (const ci of allCIs) {
    const ciId = reference(ci._id), orderId = reference(ci.order), order = sourceOrders.get(orderId);
    const invoiceDate = dateMs(ci.invoice_date);
    if (!ciId || !invoiceDate) continue;
    const storeIds = ids(references(ci.customer)), store = storeIds.length === 1 ? customerRows.get(storeIds[0]) : null;
    const sellers = ids(references(store?.sales_consultant)), existing = historical.get(ciId);
    const staffId = existing?.staff_id || (sellers.length === 1 ? sellers[0] : "unassigned");
    const staff = rule.staffVersions.get(staffId);
    if (staffId !== "unassigned" && !staff) continue;
    const orderDate = dateMs(order?.created_time), firstId = firstByCustomer.get(reference(order?.customer));
    const orderKind = order && firstId ? orderKindFor(orderId, firstId) : null;
    const currency = String(ci.currency || "").trim().toUpperCase();
    const shipment = shipmentLines(ci, itemsByCI.get(ciId) || [], originalLines, fulfillments, rule, orderKind);
    if (shipment.prismOnly) continue;
    const issues = [...shipment.issues];
    if (!order || !orderDate) issues.push("缺有效原订单或订单资料");
    else if (!firstId) issues.push("首包归属待核对");
    if (!store) issues.push("CI 门店缺失或无法唯一关联");
    if (staffId === "unassigned") issues.push("CI 门店的销售归属缺失或不唯一");
    if (!/^[A-Z]{3}$/.test(currency)) issues.push("CI 缺订单原币");
    let kitCheck = null;
    if (orderKind === "first") {
      const whole = (linesByOrder.get(orderId) || []).map(line => ({sku: skuOf(line), qty: number(line.lineitem_quantity)}));
      kitCheck = checkStarterKit(whole);
      const review = kitCheck?.code ? reviews.get(`${orderId}:${kitCheck.code}`) : null;
      if (kitCheck?.code && !starterKitReviewApproved(kitCheck, review, whole)) issues.push("首包配置待复核");
    }
    const historicalRule = snapshots.get(`${orderId}:${staffId}`);
    const selectedRule = historicalRule || ruleAtOrderDate(staff, orderDate);
    const base = !issues.length ? round(shipment.rows.filter(line => line.included).reduce((sum, line) => sum + line.amount, 0)) : null;
    const terms = calculateCommissionTerms({base, orderKind, rule: selectedRule});
    if (staff && terms.rate === null) issues.push("原订单日期的费率版本待核对");
    const blocked = issues.length > 0;
    calculated.push({
      entry_id: `ci:${ciId}:${staffId}`, entry_kind: "ci", period: chinaDate(invoiceDate).slice(0, 7), occurred_at: invoiceDate, source_id: ciId,
      commission_id: `${orderId || ciId}:${staffId}`, order_id: orderId, order_name: order?.name, ci_id: ciId, ci_no: ci.ci_no,
      staff_id: staffId, staff_name: staff?.staff_name || null, order_kind: orderKind, order_date: orderDate,
      currency, base_amount: blocked ? null : base, rate: terms.rate,
      commission_amount: blocked ? null : terms.productCommission, signing_fee: blocked ? null : 0, signing_currency: terms.signingCurrency,
      rule_version: selectedRule?.version_id || null, issues,
      commission_rule: blocked || historicalRule ? null : selectedRule,
      data: {attribution: "ci_store", invoice_date: invoiceDate, source_created_at: dateMs(ci._createdAt), store_name: existing?.data.store_name || store?.client_name || "", store_id: storeIds[0],
        shipped_at: shipment.shippedAt, kit_check: kitCheck, kit_policy: orderKind === "first" ? KIT_POLICY : null, signing_amount: selectedRule?.signing_fee || 0,
        lines: shipment.rows.map(({prism, linked, known, verifiedShipment, shipmentConflict, ...line}) => line)},
    });
  }

  const eligible = calculated.filter(row => row.order_kind === "first" && !row.issues.length && row.data.lines.some(line => line.included))
    .sort((a, b) => a.data.shipped_at - b.data.shipped_at || a.occurred_at - b.occurred_at || a.ci_id.localeCompare(b.ci_id));
  const priorSigningCI = new Map(priorEntries.filter(row => historical.has(row.ci_id) && row.signing_fee > 0)
    .map(row => [row.order_id, row.ci_id]));
  const eligibleCIIds = new Set(eligible.map(row => row.ci_id));
  const selected = new Set();
  for (const row of eligible) {
    if (selected.has(row.order_id)) continue;
    const prior = priorSigningCI.get(row.order_id);
    if (prior && eligibleCIIds.has(prior) && prior !== row.ci_id) continue;
    row.signing_fee = row.data.signing_amount;
    selected.add(row.order_id);
  }
  const result = calculated.filter(row => scopedIds.has(row.ci_id));
  await saveOrderRuleSnapshots(db, result);
  return result;
}

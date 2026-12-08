import { chinaDate, condition, dateMs, invoiceInfoObject, monthFilter, number, reference, references } from "./crm.js";
import { calculateCommissionTerms, isCommissionableLine, isPrismProduct, isValidCommissionOrder, ruleAtOrderDate } from "./commission-engine.js";
import { sourceEntry } from "./fx.js";
import { checkStarterKit, isStarterKitSku, KIT_POLICY, starterKitReviewApproved } from "./starter-kit.js";
import { classify, orderRuleSnapshots, reviewsForOrders, round, rules, saveOrderRuleSnapshots } from "./rules.js";
import { ciEntriesForOrders } from "./ledger.js";

const cancelled = new Set(["option_22aeac6ec92", "cancelled", "canceled"]);
const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
const ids = values => [...new Set(values.filter(Boolean))];
const skuOf = row => String(row?.lineitem_sku || "").trim();
const active = ci => ci.type === "order" && !!dateMs(ci.invoice_date) && !cancelled.has(ci.status);
const ordering = [{field: "invoice_date", direction: "asc"}, {field: "_id", direction: "asc"}];
const orderNumber = value => String(typeof value === "string" ? value : value?.name ?? value?._name ?? "").trim();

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

async function invoiceOrders(crm, cis) {
  const linkedIds = ids(cis.map(ci => reference(ci.order)));
  const orders = byId(await crm.related("order", "_id", linkedIds, {lookup: false}));
  const numbers = ids(cis.filter(ci => !orders.has(reference(ci.order))).map(ci => orderNumber(ci.order)));
  const byNumber = new Map();
  for (const order of await crm.related("order", "name", numbers, {lookup: false})) {
    orders.set(reference(order._id), order);
    const name = String(order.name ?? "");
    if (!byNumber.has(name)) byNumber.set(name, []);
    byNumber.get(name).push(order);
  }
  return ci => {
    const linked = orders.get(reference(ci.order));
    if (linked) return linked;
    const matches = byNumber.get(orderNumber(ci.order));
    return matches?.length === 1 ? matches[0] : null;
  };
}

function salesFromInvoiceOrderLines(rows, originals) {
  const eligible = rows.filter(line => line.included && line.linked);
  const assignments = eligible.map(line => ids(references(originals.get(line.order_line_id)?.sales_consultant)));
  if (!assignments.length || assignments.some(sellers => sellers.length !== 1)) return null;
  const staff = ids(assignments.flat());
  return staff.length === 1 ? staff[0] : null;
}

function invoiceAttribution(ci, order, stores, existing, shipment, originals) {
  const invoiceStores = ids(references(ci.customer));
  const invoiceStoreId = invoiceStores.length === 1 ? invoiceStores[0] : null;
  const invoiceStore = stores.get(invoiceStoreId);
  const invoiceSellers = ids(references(invoiceStore?.sales_consultant));
  const original = {storeId: invoiceStoreId, store: invoiceStore, attribution: "ci_store",
    staffId: existing?.staff_id || (invoiceSellers.length === 1 ? invoiceSellers[0] : null), conflict: false};
  if (original.staffId || invoiceStores.length > 1 || invoiceSellers.length > 1) return original;

  const orderStores = ids(references(order?.customer));
  if (orderStores.length !== 1) return original;
  const [storeId] = orderStores;
  if (invoiceStoreId && invoiceStoreId !== storeId) return {...original, conflict: true};
  const store = stores.get(storeId);
  if (!store) return original;
  const sellers = ids(references(store.sales_consultant));
  if (sellers.length) return {storeId, store, attribution: "order_customer", staffId: sellers.length === 1 ? sellers[0] : null, conflict: false};
  const staffId = salesFromInvoiceOrderLines(shipment.rows, originals);
  return {storeId, store, attribution: staffId ? "order_lines" : "order_customer", staffId, conflict: false};
}

function orderStoreId(order) {
  const stores = ids(references(order?.customer));
  return stores.length === 1 ? stores[0] : null;
}

function orderLinePrice(line) {
  return number(line?.lineitem_price_fcy) ?? number(line?.lineitem_price_usd);
}

function orderKit(lines, rule) {
  const products = lines.filter(line => !isPrismProduct(skuOf(line), line.lineitem_title));
  return checkStarterKit(products.map(line => {
    const sku = skuOf(line), product = classify(sku, rule);
    return {sku, qty: number(line.lineitem_quantity),
      paidCore: product?.kit_role === "main" && orderLinePrice(line) !== 0};
  }));
}

function shipmentLines(ci, orderId, items, originals, shipments, rule, orderKind) {
  const rows = items.map(item => {
    const original = originals.get(reference(item.order_detail));
    const fulfillment = shipments.get(reference(item.fulfillment_line));
    const owner = reference(fulfillment?.commercial_invoice);
    const shippedOrder = reference(fulfillment?.order), shippedOrderLine = reference(fulfillment?.order_detail);
    const shipped = number(fulfillment?.fulfilled_quantity);
    const sku = skuOf(original), product = classify(sku, rule);
    const prism = isPrismProduct(sku, original?.lineitem_title);
    const extraGift = orderKind === "first" && !isStarterKitSku(sku) && orderLinePrice(original) === 0 && number(item.amount) === 0;
    const included = !prism && !extraGift && isCommissionableLine(orderKind, sku, product);
    return {
      ci_item_id: reference(item._id), order_line_id: reference(item.order_detail), fulfillment_line_id: reference(item.fulfillment_line),
      sku, title: original?.lineitem_title, qty: number(item.quantity), order_qty: number(original?.lineitem_quantity), amount: number(item.amount),
      price: number(item.unit_price), discount: number(item.discount), shipped_at: dateMs(fulfillment?.fulfilled_at),
      included, prism, reason: prism ? "Prism 不计佣" : included ? (orderKind === "first" ? "首包计佣商品" : "Reorder 商品净额")
        : !sku || (orderKind === "first" && !product) ? "SKU 待核对" : "该商品不计佣",
      linked: !!original && reference(original.order) === orderId,
      known: !!product || extraGift,
      shipmentConflict: !!(owner && owner !== reference(ci._id))
        || !!(shippedOrder && shippedOrder !== orderId)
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
  const [orderFor, rule, initialStores] = await Promise.all([
    invoiceOrders(crm, cis), rules(crm, db),
    crm.related("customer", "_id", ids(cis.flatMap(ci => references(ci.customer))), {lookup: false}),
  ]);
  const sourceOrders = byId(cis.map(orderFor).filter(Boolean));
  const customerRows = byId(initialStores);
  const priorEntries = await ciEntriesForOrders(db, [...sourceOrders.keys()]);
  const historical = new Map(priorEntries.map(sourceEntry).filter(row => !row.issues.length && row.data.attribution === "ci_store").map(row => [row.ci_id, row]));
  const scoped = cis.filter(ci => {
    const order = orderFor(ci);
    if (order && !isValidCommissionOrder(order)) return false;
    const storeIds = ids(references(ci.customer));
    const store = storeIds.length === 1 ? customerRows.get(storeIds[0]) : null;
    const sellers = ids(references(store?.sales_consultant));
    const staffId = historical.get(reference(ci._id))?.staff_id || (sellers.length === 1 ? sellers[0] : null);
    return !staffId || rule.staffVersions.has(staffId);
  });
  if (!scoped.length) return [];
  const scopedOrderIds = ids(scoped.map(ci => reference(orderFor(ci)?._id)));
  const customers = ids(scopedOrderIds.map(id => orderStoreId(sourceOrders.get(id))));
  const [primaryItems, primaryLines, orderStores] = await Promise.all([
    crm.related("commercial_invoice_item", "commercial_invoice", scoped.map(ci => reference(ci._id))),
    crm.related("order_details", "order", scopedOrderIds),
    crm.related("customer", "_id", customers.filter(id => !customerRows.has(id)), {lookup: false}),
  ]);
  for (const row of orderStores) customerRows.set(reference(row._id), row);
  const kits = new Map();
  const primaryByOrder = groupByReference(primaryLines, "order");
  for (const id of scopedOrderIds) kits.set(id, orderKit(primaryByOrder.get(id) || [], rule));

  // Resolve the signing fee against all qualifying orders from the same CRM store,
  // even when they are being calculated in separate months or assigned to different salespeople.
  const signingStores = ids(scopedOrderIds.filter(id => kits.get(id).orderKind === "first")
    .map(id => orderStoreId(sourceOrders.get(id))));
  const signingStoreSet = new Set(signingStores);
  const history = (await crm.related("order", "customer", signingStores))
    .filter(order => signingStoreSet.has(orderStoreId(order)) && isValidCommissionOrder(order) && dateMs(order.created_time)
      && !kits.has(reference(order._id)));
  const historyIds = ids(history.map(order => reference(order._id)));
  const historyLines = await crm.related("order_details", "order", historyIds);
  const historicalLines = groupByReference(historyLines, "order");
  const signingOrderIds = scopedOrderIds.filter(id => kits.get(id).orderKind === "first");
  for (const order of history) {
    const id = reference(order._id), kit = orderKit(historicalLines.get(id) || [], rule);
    if (kit.orderKind !== "first") continue;
    signingOrderIds.push(id);
    sourceOrders.set(id, order);
    kits.set(id, kit);
  }

  const scopedIds = new Set(scoped.map(ci => reference(ci._id)));
  const [siblings, primaryShipments, reviews, snapshots, historicalEntries] = await Promise.all([
    crm.related(invoiceInfoObject, "order", signingOrderIds),
    crm.related("order_fulfillment_line", "_id", ids(primaryItems.map(row => reference(row.fulfillment_line))), {lookup: false}),
    reviewsForOrders(db, scopedOrderIds.filter(id => kits.get(id).check?.code)),
    orderRuleSnapshots(db, ids([...scopedOrderIds, ...signingOrderIds])),
    ciEntriesForOrders(db, signingOrderIds.filter(id => !scopedOrderIds.includes(id))),
  ]);
  for (const row of historicalEntries.map(sourceEntry)) {
    if (!row.issues.length && row.data.attribution === "ci_store") historical.set(row.ci_id, row);
  }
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
  const allCIs = [...scoped, ...extra], originalLines = byId([...primaryLines, ...historyLines]);
  const itemsByCI = groupByReference([...primaryItems, ...extraItems], "commercial_invoice");
  const calculated = [];
  for (const ci of allCIs) {
    const ciId = reference(ci._id), order = sourceOrders.get(reference(ci.order)) || orderFor(ci);
    const orderId = reference(order?._id) || reference(ci.order);
    const invoiceDate = dateMs(ci.invoice_date);
    if (!ciId || !invoiceDate) continue;
    const orderDate = dateMs(order?.created_time), originalStoreId = orderStoreId(order);
    const kit = kits.get(orderId), kitCheck = kit?.check || null;
    const confirmedReorder = kitCheck?.code && starterKitReviewApproved(kitCheck, reviews.get(`${orderId}:${kitCheck.code}`));
    const orderKind = confirmedReorder ? "reorder" : kit?.orderKind ?? null;
    const currency = String(ci.currency || "").trim().toUpperCase();
    const shipment = shipmentLines(ci, orderId, itemsByCI.get(ciId) || [], originalLines, fulfillments, rule, orderKind);
    if (shipment.prismOnly) continue;
    const existing = historical.get(ciId);
    const {storeId, store, attribution, staffId: assigned, conflict} = invoiceAttribution(ci, order, customerRows, existing, shipment, originalLines);
    const staffId = assigned || "unassigned", staff = rule.staffVersions.get(staffId);
    if (assigned && !staff) continue;
    const issues = [...shipment.issues];
    if (!order || !orderDate) issues.push("缺有效原订单或订单资料");
    else if (!orderKind) issues.push(kitCheck?.code ? "首包配置待复核" : "原订单商品明细或数量待核对");
    if (!store) issues.push("CI 门店缺失或无法唯一关联");
    if (conflict || (orderKind === "first" && originalStoreId && storeId && originalStoreId !== storeId)) {
      issues.push("CI 门店与原订单门店不一致");
    }
    if (orderKind === "first" && !originalStoreId) issues.push("首包缺少唯一的原订单门店");
    if (staffId === "unassigned") issues.push("CI 门店的销售归属缺失或不唯一");
    if (!/^[A-Z]{3}$/.test(currency)) issues.push("CI 缺订单原币");
    const historicalRule = snapshots.get(`${orderId}:${staffId}`);
    const selectedRule = historicalRule || ruleAtOrderDate(staff, orderDate);
    const base = !issues.length ? round(shipment.rows.filter(line => line.included).reduce((sum, line) => sum + line.amount, 0)) : null;
    const terms = calculateCommissionTerms({base, orderKind, rule: selectedRule});
    if (staff && orderKind && terms.rate === null) issues.push("原订单日期的费率版本待核对");
    const blocked = issues.length > 0;
    calculated.push({
      entry_id: `ci:${ciId}:${staffId}`, entry_kind: "ci", period: chinaDate(invoiceDate).slice(0, 7), occurred_at: invoiceDate, source_id: ciId,
      commission_id: `${orderId || ciId}:${staffId}`, order_id: orderId, order_name: order?.name, ci_id: ciId, ci_no: ci.ci_no,
      staff_id: staffId, staff_name: staff?.staff_name || null, order_kind: orderKind, order_date: orderDate,
      currency, base_amount: blocked ? null : base, rate: terms.rate,
      commission_amount: blocked ? null : terms.productCommission, signing_fee: blocked ? null : 0, signing_currency: terms.signingCurrency,
      rule_version: selectedRule?.version_id || null, issues,
      commission_rule: blocked || historicalRule ? null : selectedRule,
      data: {attribution, invoice_date: invoiceDate, source_created_at: dateMs(ci._createdAt), store_name: existing?.data.store_name || store?.client_name || "", store_id: storeId,
        shipped_at: shipment.shippedAt, kit_check: kitCheck, kit_policy: kitCheck ? KIT_POLICY : null, signing_amount: selectedRule?.signing_fee || 0,
        lines: shipment.rows.map(({prism, linked, known, verifiedShipment, shipmentConflict, ...line}) => line)},
    });
  }

  const eligible = calculated.filter(row => row.order_kind === "first" && !row.issues.length
    && row.data.signing_amount > 0 && row.data.lines.some(line => line.included))
    .sort((a, b) => a.data.shipped_at - b.data.shipped_at || a.occurred_at - b.occurred_at || a.ci_id.localeCompare(b.ci_id));
  const signedStores = new Set();
  for (const row of eligible) {
    if (signedStores.has(row.data.store_id)) continue;
    row.signing_fee = row.data.signing_amount;
    signedStores.add(row.data.store_id);
  }
  const result = calculated.filter(row => scopedIds.has(row.ci_id));
  await saveOrderRuleSnapshots(db, result);
  return result;
}

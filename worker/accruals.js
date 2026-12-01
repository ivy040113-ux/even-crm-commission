import { chinaDate, condition, dateMs, monthCheck, monthFilter, number, reference } from "./crm.js";
import { calculateCommissionTerms, isCommissionableLine, orderKindFor, ruleAtOrderDate } from "./commission-engine.js";
import { checkStarterKit, starterKitReviewApproved } from "./starter-kit.js";
import { classify, orderRuleSnapshots, reviewsForOrders, round, rules, saveOrderRuleSnapshots } from "./rules.js";
import { saveCIEntries } from "./ledger.js";

const cancelled = new Set(["option_22aeac6ec92", "cancelled", "canceled"]);
const invalidOrders = new Set(["test_order", "after_sales_order"]);
const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
const skuOf = row => String(row?.lineitem_sku || "").trim();
const isOP = order => ["option_5d714f6578e", "OP", "2B"].includes(order?.customer_type);
const validOrder = order => order && isOP(order) && !invalidOrders.has(order.order_type)
  && String(order.financial_status_1 || "").toLowerCase() !== "voided";

function ciFilter(period, orderIds) {
  const conditions = [condition("commercial_invoice", "type", "order")];
  let expression = "1";
  if (period) {
    const filters = monthFilter("_createdAt", period, "commercial_invoice");
    const start = conditions.length + 1;
    conditions.push(...filters);
    expression += ` AND (${filters.map((_, index) => index + start).join(" AND ")})`;
  }
  if (orderIds?.length) {
    const start = conditions.length + 1;
    conditions.push(...orderIds.map(id => condition("commercial_invoice", "order", {_id: id})));
    expression += ` AND (${orderIds.map((_, index) => index + start).join(" OR ")})`;
  }
  return {conditions, expression};
}

function shipmentLines(ci, items, originals, shipments, rule, orderKind) {
  const rows = items.map(item => {
    const original = originals.get(reference(item.order_detail));
    const fulfillment = shipments.get(reference(item.fulfillment_line));
    const fulfillmentOwner = reference(fulfillment?.commercial_invoice);
    const shipped = number(fulfillment?.fulfilled_quantity);
    const sku = skuOf(original), product = classify(sku, rule);
    return {
      ci_item_id: reference(item._id), order_line_id: reference(item.order_detail), fulfillment_line_id: reference(item.fulfillment_line),
      sku, title: original?.lineitem_title, qty: number(item.quantity), amount: number(item.amount),
      price: number(item.unit_price), discount: number(item.discount), shipped_at: dateMs(fulfillment?.fulfilled_at),
      staff_id: reference(original?.sales_consultant), included: isCommissionableLine(orderKind, sku, product),
      linked: !!original && reference(original.order) === reference(ci.order), known: !!product,
      shipmentConflict: !!(fulfillmentOwner && fulfillmentOwner !== reference(ci._id)) || (shipped !== null && number(item.quantity) > shipped),
    };
  });
  const issues = [];
  if (!rows.length) issues.push("CI 缺少商品明细");
  if (rows.some(line => !line.linked || !line.sku)) issues.push("商品明细缺原订单行或 SKU");
  if (rows.some(line => !line.ci_item_id || !(line.qty > 0) || line.amount === null || line.amount < 0)) issues.push("发货数量或折后金额待核对");
  if (rows.some(line => line.shipmentConflict)) issues.push("发货行的归属或数量与 CI 不符");
  if (new Set(rows.map(line => line.fulfillment_line_id).filter(Boolean)).size !== rows.filter(line => line.fulfillment_line_id).length) issues.push("CI 有重复发货行");
  if (orderKind === "first" && rows.some(line => !line.known && line.sku)) issues.push("存在未归类 SKU");
  const subtotal = number(ci.subtotal_amount);
  if (rows.length && (subtotal === null || Math.abs(round(rows.reduce((sum, row) => sum + (row.amount ?? 0), 0)) - subtotal) > .02)) {
    issues.push("CI 明细金额与商品小计不符");
  }
  const shipmentDates = rows.map(line => line.shipped_at).filter(Boolean);
  return {rows, issues, shippedAt: shipmentDates.length ? Math.max(...shipmentDates) : null};
}

export async function syncAccruals(crm, db, {period = null, orderIds = null, replacePeriod = false} = {}) {
  if (period) monthCheck(period);
  const filter = ciFilter(period, orderIds);
  const cis = await crm.all("commercial_invoice", {conditions: filter.conditions, expression: filter.expression,
    orderBy: [{field: "_createdAt", direction: "asc"}, {field: "_id", direction: "asc"}]});
  if (!cis.length) {
    if (replacePeriod && period) await saveCIEntries(db, period, []);
    return [];
  }
  const sourceOrderIds = [...new Set(cis.map(ci => reference(ci.order)).filter(Boolean))];
  const storeIds = [...new Set(cis.map(ci => reference(ci.customer)).filter(Boolean))];
  const [orderRows, stores, items, orderLines] = await Promise.all([
    crm.related("order", "_id", sourceOrderIds, {lookup: false}),
    crm.related("customer", "_id", storeIds, {lookup: false, select: ["_id", "client_name"]}),
    crm.related("commercial_invoice_item", "commercial_invoice", cis.map(ci => reference(ci._id))),
    crm.related("order_details", "order", sourceOrderIds),
  ]);
  const sourceOrders = byId(orderRows), customerRows = byId(stores), originalLines = byId(orderLines);
  const scopedOrders = orderRows.filter(validOrder);
  const customers = [...new Set(scopedOrders.map(row => reference(row.customer)).filter(Boolean))];
  const [historyOrders, reviews, snapshots, rule] = await Promise.all([
    crm.related("order", "customer", customers),
    reviewsForOrders(db, sourceOrderIds), orderRuleSnapshots(db, sourceOrderIds), rules(crm, db),
  ]);
  const firstByCustomer = new Map();
  for (const order of historyOrders.filter(validOrder).sort((a, b) => (dateMs(a.created_time) ?? Infinity) - (dateMs(b.created_time) ?? Infinity)
    || reference(a._id).localeCompare(reference(b._id), "en", {numeric: true}))) {
    const customerId = reference(order.customer);
    if (!firstByCustomer.has(customerId)) firstByCustomer.set(customerId, reference(order._id));
  }
  const firstOrderIds = scopedOrders.filter(order => firstByCustomer.get(reference(order.customer)) === reference(order._id)).map(order => reference(order._id));
  const siblingCIs = await crm.related("commercial_invoice", "order", firstOrderIds);
  const firstCI = new Map();
  for (const ci of siblingCIs.filter(row => row.type === "order" && !cancelled.has(row.status) && dateMs(row._createdAt))
    .sort((a, b) => dateMs(a._createdAt) - dateMs(b._createdAt) || reference(a._id).localeCompare(reference(b._id), "en", {numeric: true}))) {
    const orderId = reference(ci.order);
    if (!firstCI.has(orderId)) firstCI.set(orderId, reference(ci._id));
  }
  const [fulfillmentRows] = await Promise.all([
    crm.related("order_fulfillment_line", "_id", items.map(row => reference(row.fulfillment_line)), {lookup: false}),
  ]);
  const shipments = byId(fulfillmentRows), calculated = [];

  for (const ci of cis) {
    const ciId = reference(ci._id), orderId = reference(ci.order), order = sourceOrders.get(orderId);
    if (!validOrder(order) || cancelled.has(ci.status) || ci.type !== "order") continue;
    const createdAt = dateMs(ci._createdAt);
    if (!createdAt) continue;
    const ciPeriod = chinaDate(createdAt).slice(0, 7);
    if (period && ciPeriod !== period) continue;
    const store = customerRows.get(reference(ci.customer));
    const orderDate = dateMs(order.created_time);
    const orderKind = orderKindFor(orderId, firstByCustomer.get(reference(order.customer)));
    const shipment = shipmentLines(ci, items.filter(item => reference(item.commercial_invoice) === ciId), originalLines, shipments, rule, orderKind);
    const commonIssues = [...shipment.issues];
    if (!firstByCustomer.get(reference(order.customer))) commonIssues.push("首包归属待核对");
    if (!/^[A-Z]{3}$/.test(String(ci.currency || "").toUpperCase())) commonIssues.push("CI 缺订单原币");
    let kitCheck = null;
    if (orderKind === "first") {
      const whole = orderLines.filter(line => reference(line.order) === orderId).map(line => ({sku: skuOf(line), qty: number(line.lineitem_quantity)}));
      kitCheck = checkStarterKit(order.customer_type, whole);
      const review = kitCheck?.code ? reviews.get(`${orderId}:${kitCheck.code}`) : null;
      if (kitCheck?.code && !starterKitReviewApproved(kitCheck, review)) commonIssues.push("首包配置待复核");
      if (!firstCI.has(orderId)) commonIssues.push("首张 CI 待核对");
    }
    const groups = new Map();
    for (const line of shipment.rows) {
      const staffId = line.staff_id || "unassigned";
      if (!groups.has(staffId)) groups.set(staffId, []);
      groups.get(staffId).push(line);
    }
    if (!groups.size) groups.set("unassigned", []);
    for (const [staffId, staffRows] of groups) {
      const actualStaffId = staffId === "unassigned" ? "" : staffId;
      const staff = actualStaffId ? rule.staffVersions.get(actualStaffId) : null;
      const issues = [...commonIssues];
      if (!actualStaffId) issues.push("订单行缺销售顾问");
      else if (!staff) issues.push("销售未配置佣金规则");
      const historicalRule = actualStaffId ? snapshots.get(`${orderId}:${actualStaffId}`) : null;
      const selectedRule = historicalRule || (staff ? ruleAtOrderDate(staff, orderDate) : null);
      if (staff && !selectedRule) issues.push("原订单日期的费率版本待核对");
      const rate = selectedRule && orderKind ? selectedRule[orderKind === "first" ? "starter_rate" : "reorder_rate"] : null;
      if (rate === null || rate === undefined) issues.push("销售费率待核对");
      const base = staffRows.some(line => line.included) ? round(staffRows.filter(line => line.included).reduce((sum, line) => sum + (line.amount ?? 0), 0)) : 0;
      const terms = calculateCommissionTerms({base, orderKind, rule: selectedRule,
        includeSigningFee: orderKind === "first" && ciId === firstCI.get(orderId)});
      const blocked = issues.length > 0;
      const staffName = staff?.staff_name || (actualStaffId ? "未配置销售" : "未分配");
      calculated.push({
        entry_id: `ci:${ciId}:${staffId}`, entry_kind: "ci", period: ciPeriod, occurred_at: createdAt, source_id: ciId,
        commission_id: `${orderId}:${staffId}`, order_id: orderId, order_name: order.name, ci_id: ciId, ci_no: ci.ci_no,
        staff_id: staffId, staff_name: staffName, order_kind: orderKind, order_date: orderDate,
        currency: String(ci.currency || "").toUpperCase(), base_amount: base, rate,
        commission_amount: blocked ? null : terms.productCommission,
        signing_fee: blocked ? null : terms.signingFee, signing_currency: terms.signingCurrency,
        rule_version: selectedRule?.version_id || null, issues,
        commission_rule: historicalRule ? null : selectedRule,
        data: {store_name: store?.client_name || "", shipped_at: shipment.shippedAt, kit_check: kitCheck,
          lines: staffRows.map(({linked, known, shipmentConflict, ...line}) => ({...line, staff_name: staffName, rate}))},
      });
    }
  }
  calculated.sort((a, b) => a.occurred_at - b.occurred_at || a.entry_id.localeCompare(b.entry_id));
  await saveOrderRuleSnapshots(db, calculated);
  if (replacePeriod && period) await saveCIEntries(db, period, calculated);
  else if (calculated.length) await saveCIEntries(db, null, calculated);
  return calculated;
}

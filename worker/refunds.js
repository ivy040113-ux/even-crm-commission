import { chinaDate, dateMs, invoiceInfoObject, monthCheck, monthFilter, number, reference, references } from "./crm.js";
import { calculateAccruals } from "./accruals.js";
import { isPrismProduct, isValidCommissionOrder } from "./commission-engine.js";
import { round, rules } from "./rules.js";
import { KIT_POLICY } from "./starter-kit.js";

const validStatuses = new Set(["active", "used", "option_active"]);
const excludedSKUs = new Set(["SHIPPING", "VAT", "TAX"]);
const skuKey = value => String(value || "").trim().toUpperCase();
const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
const ids = values => [...new Set(values.filter(Boolean))];
const tolerance = .02;

export function matchRefund(detail, lines, aliases) {
  if (!lines.length) return {issue: "未找到有效原 CI 商品计提"};
  const sku = skuKey(detail.sku), targets = new Set([sku, ...(aliases[sku] || []).map(skuKey)].filter(Boolean));
  const amount = number(detail.refund_amount), quantity = number(detail.qty);
  const description = String(detail.description || "").trim().toLowerCase();
  const identified = lines.filter(({line}) => targets.has(skuKey(line.sku)));
  const plausible = ({line}) => quantity > 0 && quantity <= line.qty && amount !== null && amount >= 0
    && amount <= line.amount + tolerance && (line.amount === 0 || amount > 0);
  const pool = (identified.length ? identified : lines).filter(plausible);
  if (identified.length && pool.length === 1) return {candidate: pool[0], method: "SKU／别名"};
  const exact = pool.filter(({line}) => Math.abs(amount - line.amount * quantity / line.qty) <= tolerance);
  if (identified.length && exact.length === 1) return {candidate: exact[0], method: "SKU 与金额"};
  const titled = pool.filter(({line}) => {
    const title = String(line.title || "").trim().toLowerCase();
    return description.length >= 3 && title && (title.includes(description) || description.includes(title));
  });
  if (titled.length === 1 && (identified.length || exact.includes(titled[0]))) return {candidate: titled[0], method: "商品名称与金额"};
  return {issue: pool.length > 1 ? "退款对应多张 CI 或商品行" : "退款 SKU、金额或数量与原 CI 无法核对"};
}

function refundRow(detail, note, order, period, issue = "") {
  const orderId = reference(order?._id), detailId = reference(detail?._id);
  const noteId = reference(note._id);
  return {
    entry_id: `refund:${detailId || noteId + ":missing"}`, entry_kind: "refund", period, occurred_at: dateMs(note._createdAt),
    source_id: detailId || noteId, commission_id: `${orderId || noteId}:unassigned`, order_id: orderId,
    order_name: order?.name, ci_id: null, ci_no: null, staff_id: "unassigned", staff_name: null, order_kind: null,
    order_date: dateMs(order?.created_time), currency: note.currency_code || null, base_amount: null, rate: null,
    commission_amount: null, signing_fee: null, signing_currency: null, rule_version: null, issues: issue ? [issue] : [],
    data: {kit_policy: KIT_POLICY, cn_no: note.cn_no, credit_note_id: noteId, credit_note_status: note.status, refund_sku: detail?.sku,
      refund_description: detail?.description, refund_qty: number(detail?.qty), refund_amount: number(detail?.refund_amount)},
  };
}

export async function calculateRefunds(crm, db, period, offset) {
  monthCheck(period);
  const current = (await crm.all("credit_note", {conditions: monthFilter("_createdAt", period, "credit_note")}))
    .filter(note => validStatuses.has(note.status));
  if (!current.length) return {rows: [], next: null};
  const currentDetails = await crm.related("refund_details", "lookup_1e244ada11f", current.map(note => reference(note._id)));
  const allOrders = ids([...currentDetails.map(detail => reference(detail.order_no)), ...current.flatMap(note => references(note.order_no))]).sort();
  const requestedOrders = allOrders.slice(offset, offset + 16), selected = new Set(requestedOrders);
  const next = offset + requestedOrders.length < allOrders.length ? offset + requestedOrders.length : null;
  const selectedDetails = currentDetails.filter(detail => {
    const orderId = reference(detail.order_no);
    return selected.has(orderId) || (!orderId && offset === 0);
  });
  const [orders, afterSales, allDetails, orderLines, rule] = await Promise.all([
    crm.related("order", "_id", requestedOrders, {lookup: false}),
    crm.related("after_sales_order", "order", requestedOrders),
    crm.related("refund_details", "order_no", requestedOrders),
    crm.related("order_details", "order", requestedOrders), rules(crm, db),
  ]);
  const orderMap = byId(orders);
  const productsByOrder = new Map();
  for (const line of orderLines) {
    const orderId = reference(line.order), sku = skuKey(line.lineitem_sku);
    if (!sku) continue;
    if (!productsByOrder.has(orderId)) productsByOrder.set(orderId, new Map());
    const products = productsByOrder.get(orderId);
    products.set(sku, (products.get(sku) ?? true) && isPrismProduct(sku, line.lineitem_title));
  }
  const refundsConfirmed = new Set(afterSales.filter(row => row.refund_status === "refunded").map(row => reference(row.order)));
  const details = [...byId([...allDetails, ...selectedDetails]).values()];
  const originalInvoices = await crm.related(invoiceInfoObject, "order", requestedOrders);
  const entries = await calculateAccruals(crm, db, originalInvoices);
  const allNotes = byId([...await crm.related("credit_note", "_id", ids(details.map(detail => reference(detail.lookup_1e244ada11f))), {lookup: false}), ...current]);
  const linesByOrder = new Map(), allocations = new Map(), reversed = new Set(), rows = [];
  for (const entry of entries.filter(row => !row.issues.length && row.commission_amount !== null)) {
    if (!linesByOrder.has(entry.order_id)) linesByOrder.set(entry.order_id, []);
    linesByOrder.get(entry.order_id).push(...entry.data.lines.map(line => ({entry, line})));
  }

  const stamped = details.map(detail => {
    const note = allNotes.get(reference(detail.lookup_1e244ada11f));
    return {detail, note, occurredAt: dateMs(note?._createdAt)};
  }).filter(({note, occurredAt}) => note && validStatuses.has(note.status) && occurredAt && chinaDate(occurredAt).slice(0, 7) <= period)
    .sort((a, b) => a.occurredAt - b.occurredAt || reference(a.detail._id).localeCompare(reference(b.detail._id)));
  for (const {detail, note, occurredAt} of stamped) {
    const sku = skuKey(detail.sku);
    if (excludedSKUs.has(sku) || isPrismProduct(sku, detail.description)) continue;
    const orderId = reference(detail.order_no), order = orderMap.get(orderId), noteOrders = references(note.order_no);
    const products = productsByOrder.get(orderId);
    const matchedProducts = [sku, ...(rule.refundAliases[sku] || []).map(skuKey)].map(key => products?.get(key))
      .filter(value => value !== undefined);
    if (matchedProducts.length && matchedProducts.every(Boolean)) continue;
    if (order && !isValidCommissionOrder(order)) continue;
    const month = chinaDate(occurredAt).slice(0, 7), currentMonth = month === period;
    const lines = (linesByOrder.get(orderId) || []).filter(({entry}) => entry.occurred_at <= occurredAt && entry.data.shipped_at <= occurredAt);
    const row = refundRow(detail, note, order, month);
    const emit = issue => {
      if (issue) row.issues.push(issue);
      if (currentMonth) rows.push(row);
    };
    if (!orderId || !order || !noteOrders.includes(orderId) || !refundsConfirmed.has(orderId)) {
      emit("退款单据与售后订单无法核对"); continue;
    }
    if (sku === "ADJUSTMENT") { emit("价格调整需复核原 CI 商品"); continue; }
    const {candidate, method, issue} = matchRefund(detail, lines, rule.refundAliases);
    if (!candidate) { emit(issue); continue; }
    const {entry, line} = candidate;
    if (!line.included) continue;
    if (String(note.currency_code || "").trim().toUpperCase() !== entry.currency) { emit("退款币种与原 CI 不一致"); continue; }

    const previous = allocations.get(line.ci_item_id) || {amount: 0, quantity: 0};
    const amount = number(detail.refund_amount), quantity = number(detail.qty);
    const applied = Math.min(amount, round(line.amount - previous.amount));
    const allocated = {amount: round(previous.amount + applied), quantity: previous.quantity + quantity};
    if (amount > applied + tolerance || (line.amount === 0 && allocated.quantity > line.qty) || (line.amount > 0 && applied <= 0)) {
      emit("累计退款超过原 CI 商品的剩余金额或数量"); continue;
    }
    allocations.set(line.ci_item_id, allocated);
    Object.assign(row, {
      commission_id: entry.commission_id, ci_id: entry.ci_id, ci_no: entry.ci_no, staff_id: entry.staff_id,
      staff_name: entry.staff_name, order_kind: entry.order_kind, currency: entry.currency, rate: entry.rate,
      base_amount: -applied, commission_amount: -round(applied * entry.rate), signing_fee: 0, signing_currency: entry.signing_currency, rule_version: entry.rule_version,
      data: {...row.data, store_name: entry.data.store_name, match_method: method,
        ratio: line.amount > 0 ? applied / line.amount : quantity / line.qty, original_ci_entry_id: entry.entry_id,
        original_order_line_id: line.order_line_id, original_ci_item_id: line.ci_item_id, original_sku: line.sku,
        original_amount: line.amount, original_qty: line.qty},
    });
    emit();
    if (entry.order_kind !== "first" || reversed.has(orderId)) continue;
    const allEligible = (linesByOrder.get(orderId) || []).filter(({line}) => line.included);
    const originallySigned = allEligible.find(item => item.entry.signing_fee > 0)?.entry;
    if (!originallySigned || !allEligible.every(({line: original}) => {
      const refunded = allocations.get(original.ci_item_id);
      return refunded && (original.amount > 0 ? refunded.amount >= original.amount - tolerance : refunded.quantity >= original.qty);
    })) continue;
    reversed.add(orderId);
    if (!currentMonth) continue;
    rows.push({
      ...row, entry_id: `signing:${orderId}`, entry_kind: "signing_reversal", commission_id: originallySigned.commission_id,
      staff_id: originallySigned.staff_id, staff_name: originallySigned.staff_name, ci_id: originallySigned.ci_id, ci_no: originallySigned.ci_no,
      base_amount: 0, commission_amount: 0, signing_fee: -originallySigned.signing_fee, signing_currency: originallySigned.signing_currency,
      currency: originallySigned.currency, rate: originallySigned.rate, rule_version: originallySigned.rule_version,
      data: {...row.data, original_ci_entry_id: originallySigned.entry_id, reason: "首包计佣商品全退"},
    });
  }

  const detailNoteIds = new Set(currentDetails.map(detail => reference(detail.lookup_1e244ada11f)));
  for (const note of current.filter(row => !detailNoteIds.has(reference(row._id)))) {
    const linkedOrders = references(note.order_no);
    if (linkedOrders.length === 1 ? !selected.has(linkedOrders[0]) : offset !== 0) continue;
    const order = linkedOrders.length === 1 ? orderMap.get(linkedOrders[0]) : null;
    if (order && !isValidCommissionOrder(order)) continue;
    rows.push(refundRow(null, note, order, period, "Credit Note 缺少退款商品明细"));
  }
  return {rows, next};
}

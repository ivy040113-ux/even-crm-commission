// Shared commission policy for CI accruals and their refund adjustments.
// Calculate the source amounts before the ledger converts them at the monthly rate.
const round = (value, digits = 6) => Math.round((value + 1e-9) * 10 ** digits) / 10 ** digits;
const invalidOrderTypes = new Set(["test_order", "after_sales_order", "cancelled", "canceled", "voided"]);

export function isValidCommissionOrder(order) {
  return !!order && !invalidOrderTypes.has(order.order_type);
}

export function orderKindFor(orderId, firstId) {
  return orderId === firstId ? "first" : "reorder";
}

export function ruleAtOrderDate(staffRule, orderDate) {
  const versions = staffRule?.versions;
  if (!versions) return null;
  if (orderDate == null && versions.length > 1) return null;
  return versions.findLast(version => version.effective_at === null || version.effective_at <= orderDate);
}

export function isPrismProduct(sku, title) {
  const normalize = value => String(value ?? "").normalize("NFKC").trim().replaceAll("_", " ");
  return /\bPRISM(?:S\b|\b|\d)/i.test(normalize(sku)) || /\bPRISMS?\b/i.test(normalize(title));
}

export function isCommissionableLine(orderKind, sku, rule) {
  const normalized = String(sku || "").trim().toUpperCase();
  if (!normalized || ["SHIPPING", "VAT", "TAX"].includes(normalized)) return false;
  // Reorder uses all product rows. VAT and freight live on the CRM order header,
  // so they are excluded by never using the order header total as the base.
  if (orderKind === "reorder") return true;
  if (orderKind !== "first" || !rule) return false;
  return !!(rule.commissionable || (normalized === "99990006" && rule.kit_role === "reserved_frame"));
}

export function calculateCommissionTerms({base, orderKind, rule}) {
  const rate = rule?.[orderKind === "first" ? "starter_rate" : "reorder_rate"] ?? null;
  return {
    rate,
    productCommission: base === null || base === undefined || rate === null ? null : round(base * rate),
    signingCurrency: rule?.signing_fee_currency,
  };
}

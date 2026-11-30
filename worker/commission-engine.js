// Shared commission policy for both CI accruals and cash-based settlements.
// Financial inputs stay in their source currency until the settlement FX step.
export const COMMISSION_ENGINE_POLICY = "order-line-staff-ci-accrual-v1";

const round = (value, digits = 6) => Math.round((value + 1e-9) * 10 ** digits) / 10 ** digits;

export function commissionId(orderId, staffId) {
  return orderId && staffId ? `${orderId}:${staffId}` : "";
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

export function shouldFlagUnknownSku(orderKind, sku, rule) {
  const normalized = String(sku || "").trim();
  return !normalized || (orderKind === "first" && !rule);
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

export function calculateCommissionTerms({base, orderKind, rule, includeSigningFee = false}) {
  const rate = rule?.[orderKind === "first" ? "starter_rate" : "reorder_rate"] ?? null;
  return {
    rate,
    productCommission: base === null || base === undefined || rate === null ? null : round(base * rate),
    signingFee: base === null || base === undefined ? null : includeSigningFee ? rule?.signing_fee || 0 : 0,
    signingCurrency: rule?.signing_fee_currency,
    settlementCurrency: rule?.settlement_currency,
  };
}

export const KIT_POLICY = "starter-kit-scope-v3";

const channels = {
  option_5d714f6578e: "OP", OP: "OP", "2B": "OP",
  option_d714f6578e5: "CE", CE: "CE",
};
const brochure = {skus: ["30510131", "30510134"], quantity: 1};
const brochureLabel = brochure.skus.join(" / ");
const common = {
  S200M1XNAH: 1, S200M1XNAZ: 1, S200M1XNBH: 1, S200M1XNBL: 1,
  S200P1XXAH: 1, S200P1XXAZ: 1, S200P1XXBH: 1, S200P1XXBL: 1,
  B210M1AXXX: 1, B210M1DXXX: 1, B210K1OXXX: 2, "30510088": 1, "30510054": 1,
};
const templates = {
  "4+6": {...common, "99990006": 6, "99990003": 0},
  "4+11+1": {...common, "99990006": 11, "99990003": 1},
};

export function starterKitTemplates() {
  return structuredClone({policy: KIT_POLICY, channel: "OP", brochure, templates});
}

function skuQuantities(lines) {
  const quantities = new Map();
  for (const line of lines) quantities.set(line.sku, (quantities.get(line.sku) || 0) + (line.qty || 0));
  return sku => quantities.get(sku) || 0;
}

export function checkStarterKit(sourceChannel, lines) {
  const channel = channels[sourceChannel];
  if (channel === "CE") return null;
  if (channel !== "OP") return {code: "kit_scope_review", reason: "missing_channel"};
  const actual = skuQuantities(lines);
  const reserved = actual("99990006"), gift = actual("99990003");
  const brochureQty = brochure.skus.reduce((sum, sku) => sum + actual(sku), 0);
  const displayCount = ["30510088", "30510054"].filter(sku => actual(sku) > 0).length;
  if (!(reserved > 0 || gift > 0 || displayCount === 2 || (displayCount === 1 && brochureQty > 0))) {
    return {code: "kit_scope_review", reason: "no_kit_signals"};
  }

  const option = reserved === 11 || (reserved !== 6 && gift > 0) ? "4+11+1" : "4+6";
  const differences = Object.entries(templates[option]).map(([sku, expected]) => ({sku, expected, actual: actual(sku)}))
    .filter(row => row.expected !== row.actual);
  if (brochureQty !== brochure.quantity) differences.push({sku: brochureLabel, expected: brochure.quantity, actual: brochureQty});
  return {option, differences, code: differences.length ? "kit_review" : null};
}

export function starterKitReviewApproved(check, review, lines) {
  if (review?.decision !== "approved") return false;
  if (review.kit_policy === KIT_POLICY) return review.kit_check === JSON.stringify(check);
  if (review.kit_policy !== "starter-kit-scope-v2") return false;
  if (check.code === "kit_scope_review") return review.kit_check === JSON.stringify(check);

  // A prior approval remains applicable to the identical order quantities.
  const actual = skuQuantities(lines);
  const oldTemplate = {...templates[check.option], ...Object.fromEntries(brochure.skus.map(sku => [sku, 1]))};
  const differences = Object.entries(oldTemplate).map(([sku, expected]) => ({sku, expected, actual: actual(sku)}))
    .filter(row => row.expected !== row.actual);
  return review.kit_check === JSON.stringify({option: check.option, differences, code: "kit_review"});
}

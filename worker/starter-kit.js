export const KIT_POLICY = "starter-kit-scope-v4";

const brochure = {skus: ["30510131", "30510134"], quantity: 1};
const brochureLabel = brochure.skus.join(" / ");
const displays = ["30510088", "30510054"];
const accessories = new Set([...displays, "B210K1OXXX", brochureLabel]);
const common = {
  S200M1XNAH: 1, S200M1XNAZ: 1, S200M1XNBH: 1, S200M1XNBL: 1,
  S200P1XXAH: 1, S200P1XXAZ: 1, S200P1XXBH: 1, S200P1XXBL: 1,
  B210M1AXXX: 1, B210M1DXXX: 1, B210K1OXXX: 2, "30510088": 1, "30510054": 1,
};
const templates = {
  "4+6": {...common, "99990006": 6, "99990003": 0},
  "4+11+1": {...common, "99990006": 11, "99990003": 1},
};
const templateSkus = new Set([...Object.keys(templates["4+6"]), ...brochure.skus]);

export function starterKitTemplates() {
  return structuredClone({policy: KIT_POLICY, brochure, templates});
}

export const isStarterKitSku = sku => templateSkus.has(sku);

export function checkStarterKit(lines) {
  if (!lines.length || lines.some(line => !line.sku || !Number.isSafeInteger(line.qty) || line.qty < 0)) {
    return {orderKind: null, check: null};
  }

  const quantities = new Map();
  const extras = new Map();
  for (const {sku, qty, paidCore} of lines) {
    quantities.set(sku, (quantities.get(sku) || 0) + qty);
    if (!templateSkus.has(sku) && paidCore && qty) extras.set(sku, (extras.get(sku) || 0) + qty);
  }
  const actual = sku => quantities.get(sku) || 0;
  const brochureQty = brochure.skus.reduce((sum, sku) => sum + actual(sku), 0);
  const extraDifferences = [...extras].sort(([a], [b]) => a.localeCompare(b))
    .map(([sku, qty]) => ({sku, expected: 0, actual: qty}));

  const candidates = Object.entries(templates).map(([option, template]) => {
    const differences = Object.entries(template).map(([sku, expected]) => ({sku, expected, actual: actual(sku)}))
      .filter(row => row.expected !== row.actual);
    if (brochureQty !== brochure.quantity) differences.push({sku: brochureLabel, expected: brochure.quantity, actual: brochureQty});
    differences.push(...extraDifferences);
    const distance = differences.reduce((sum, row) => sum + Math.abs(row.actual - row.expected), 0);
    return {option, differences, distance};
  });
  const [closest] = candidates.sort((a, b) => a.distance - b.distance);
  if (!closest.distance) return {orderKind: "first", check: {...closest, code: null}};

  const displayCount = displays.filter(sku => actual(sku) > 0).length;
  const kitSignals = actual("99990006") > 0 || actual("99990003") > 0
    || displayCount === 2 || (displayCount === 1 && brochureQty > 0);
  const accessoriesMissing = closest.differences.every(row => accessories.has(row.sku) && row.actual < row.expected);
  if ((kitSignals && closest.distance <= 2) || accessoriesMissing) {
    return {orderKind: null, check: {...closest, code: "kit_review"}};
  }
  return {orderKind: "reorder", check: null};
}

export function starterKitReviewApproved(check, review) {
  return review?.decision === "approved" && review.resolution === "non_kit" && review.kit_policy === KIT_POLICY
    && review.kit_check === JSON.stringify(check);
}

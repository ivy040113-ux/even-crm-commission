export const settlementCurrencies = ["EUR", "USD"];
export const isSettlementCurrency = currency => settlementCurrencies.includes(currency);
export const settlementSQL = settlementCurrencies.map(currency => `'${currency}'`).join(",");
export const firstSettlementPolicy = 2;

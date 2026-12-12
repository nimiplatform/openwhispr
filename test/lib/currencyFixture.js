// Expected display amounts use major units. The components receive minor units.
exports.usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format;
exports.eur = new Intl.NumberFormat(undefined, { style: "currency", currency: "EUR" }).format;

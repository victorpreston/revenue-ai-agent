const exponentCache = new Map<string, number>();

export function currencyExponent(currency: string): number {
  const code = currency.toUpperCase();
  const cached = exponentCache.get(code);
  if (cached !== undefined) return cached;
  const exponent = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions()
    .maximumFractionDigits;
  if (exponent === undefined) throw new Error(`Unknown currency ${code}`);
  exponentCache.set(code, exponent);
  return exponent;
}

export function toMinor(amount: number | string, currency: string): number {
  const value = typeof amount === "string" ? Number(amount) : amount;
  if (!Number.isFinite(value)) throw new Error(`Invalid amount ${String(amount)}`);
  return Math.round(value * 10 ** currencyExponent(currency));
}

export function fromMinor(amountMinor: number, currency: string): number {
  return amountMinor / 10 ** currencyExponent(currency);
}

export function convertMinor(amountMinor: number, from: string, to: string, rate: number): number {
  if (from.toUpperCase() === to.toUpperCase()) return amountMinor;
  return Math.round(fromMinor(amountMinor, from) * rate * 10 ** currencyExponent(to));
}

const MONTHS_PER_INTERVAL: Record<"day" | "week" | "month" | "year", number> = {
  day: 12 / 365,
  week: 12 / 52,
  month: 1,
  year: 12,
};

export function monthlyAmountMinor(
  amountMinor: number,
  interval: keyof typeof MONTHS_PER_INTERVAL,
  intervalCount: number,
): number {
  return Math.round(amountMinor / (MONTHS_PER_INTERVAL[interval] * Math.max(intervalCount, 1)));
}

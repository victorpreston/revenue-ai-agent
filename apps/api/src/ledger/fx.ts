import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { fxRates } from "../db/schema.js";
import { convertMinor } from "../lib/money.js";

export class MissingFxRateError extends Error {
  constructor(readonly currency: string, readonly reportingCurrency: string) {
    super(`No FX rate from ${currency} to ${reportingCurrency}. Add one with PUT /api/admin/fx-rates/${currency}.`);
  }
}

export async function getRate(db: DbOrTx, currency: string, reportingCurrency: string): Promise<number> {
  const code = currency.toUpperCase();
  if (code === reportingCurrency) return 1;
  const [row] = await db.select().from(fxRates).where(eq(fxRates.currency, code)).limit(1);
  if (!row) throw new MissingFxRateError(code, reportingCurrency);
  return Number(row.rateToReporting);
}

export async function toReportingMinor(
  db: DbOrTx,
  amountMinor: number,
  currency: string,
  reportingCurrency: string,
): Promise<number> {
  const rate = await getRate(db, currency, reportingCurrency);
  return convertMinor(amountMinor, currency, reportingCurrency, rate);
}

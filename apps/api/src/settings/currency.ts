import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { query } from "../db/rows.js";
import { auditLog, fxRates } from "../db/schema.js";
import { currencyExponent } from "../lib/money.js";
import { SettingsError, type SettingsService } from "./service.js";

export async function listCurrencies(db: Db, reporting: string) {
  const rates = await db.select().from(fxRates).orderBy(asc(fxRates.currency));
  const usage = await query<{ currency: string; uses: unknown }>(
    db,
    sql`select currency, count(*) as uses from (
          select currency from plans union all
          select currency from subscriptions union all
          select currency from payments
        ) used group by currency`,
  );
  const uses = new Map(usage.map((row) => [row.currency, Number(row.uses)]));
  return {
    reporting,
    currencies: [
      {
        currency: reporting,
        name: currencyName(reporting) ?? reporting,
        rateToReporting: 1,
        reporting: true,
        inUse: uses.get(reporting) ?? 0,
        updatedAt: null,
      },
      ...rates.map((rate) => ({
        currency: rate.currency,
        name: currencyName(rate.currency) ?? rate.currency,
        rateToReporting: Number(rate.rateToReporting),
        reporting: false,
        inUse: uses.get(rate.currency) ?? 0,
        updatedAt: rate.updatedAt.toISOString(),
      })),
    ],
  };
}

const CURRENCY_NAMES = new Intl.DisplayNames(["en"], { type: "currency", fallback: "none" });

export function currencyName(code: string): string | undefined {
  return /^[A-Z]{3}$/.test(code) ? CURRENCY_NAMES.of(code) : undefined;
}

export function assertCurrency(code: string): string {
  const currency = code.toUpperCase();
  if (!currencyName(currency)) throw new SettingsError(`${code} is not an ISO 4217 currency`);
  return currency;
}

export async function setRate(db: Db, reporting: string, code: string, rate: number) {
  const currency = assertCurrency(code);
  if (currency === reporting) throw new SettingsError("The reporting currency always has a rate of 1");
  if (!(rate > 0) || !Number.isFinite(rate)) throw new SettingsError("The rate must be a positive number");
  const value = String(rate);
  await db
    .insert(fxRates)
    .values({ currency, rateToReporting: value })
    .onConflictDoUpdate({ target: fxRates.currency, set: { rateToReporting: value, updatedAt: new Date() } });
  await db.insert(auditLog).values({ actor: "settings", action: "currency.rate_set", subject: currency, details: { rate } });
}

export async function removeCurrency(db: Db, reporting: string, code: string) {
  const currency = assertCurrency(code);
  if (currency === reporting) throw new SettingsError("Choose a different reporting currency before removing this one");
  const { currencies } = await listCurrencies(db, reporting);
  const entry = currencies.find((item) => item.currency === currency);
  if (!entry) throw new SettingsError(`${currency} is not set up`);
  if (entry.inUse > 0) throw new SettingsError(`${currency} is used by ${entry.inUse} plans, subscriptions or payments`);
  await db.delete(fxRates).where(eq(fxRates.currency, currency));
  await db.insert(auditLog).values({ actor: "settings", action: "currency.removed", subject: currency, details: {} });
}

export async function changeReportingCurrency(db: Db, settings: SettingsService, from: string, code: string) {
  const to = assertCurrency(code);
  if (to === from) return;
  await db.transaction(async (tx) => {
    const rows = await tx.select().from(fxRates).for("update");
    const target = rows.find((row) => row.currency === to);
    if (!target) throw new SettingsError(`Add ${to} with an exchange rate before making it the reporting currency`);
    const pivot = Number(target.rateToReporting);

    const rebased = new Map<string, number>([[from, 1 / pivot]]);
    for (const row of rows) if (row.currency !== to) rebased.set(row.currency, Number(row.rateToReporting) / pivot);

    await tx.delete(fxRates);
    for (const [currency, rate] of rebased) {
      await tx.insert(fxRates).values({ currency, rateToReporting: String(rate) });
    }

    const factor = (currency: string) => {
      const rate = currency === to ? 1 : rebased.get(currency);
      if (rate === undefined) throw new SettingsError(`No exchange rate for ${currency}`);
      return rate * 10 ** (currencyExponent(to) - currencyExponent(currency));
    };
    const used = await query<{ currency: string }>(
      tx,
      sql`select distinct currency from payments union select distinct currency from subscription_events`,
    );
    for (const { currency } of used) {
      const multiplier = factor(currency);
      await tx.execute(
        sql`update payments set amount_reporting_minor = round(amount_minor * ${multiplier}::numeric) where currency = ${currency}`,
      );
      await tx.execute(
        sql`update subscription_events set mrr_delta_minor = round(native_delta_minor * ${multiplier}::numeric) where currency = ${currency}`,
      );
    }
    await tx.execute(
      sql`update subscriptions s set mrr_minor = coalesce((select sum(e.mrr_delta_minor) from subscription_events e where e.subscription_id = s.id), 0)`,
    );
    await settings.storeReportingCurrency(tx, to);
    await tx.insert(auditLog).values({ actor: "settings", action: "currency.reporting_changed", subject: to, details: { from } });
  });
}

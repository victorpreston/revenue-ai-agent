import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { customers, fxRates, plans } from "../db/schema.js";
import { recordPayment } from "../ledger/payments.js";
import { applySubscriptionState, type SubscriptionState } from "../ledger/subscriptions.js";
import { addInterval } from "../providers/mpesa/billing.js";
import { DEMO_FX_RATES, PLAN_CATALOG } from "./catalog.js";

const COMPANY_PARTS = [
  ["Apex", "Kestrel", "Orion", "Solaris", "Nimbus", "Meridian", "Vortex", "Clearfield", "Northgate", "Delphi", "Savanna", "Kilima", "Baobab", "Tana", "Mara", "Rift", "Amani", "Jambo", "Zuri", "Pwani", "Lakeside", "Harbor", "Summit", "Cedar", "Atlas"],
  ["Analytics", "Media", "Fintech", "Health", "Cloud", "Logistics", "Labs", "Foods", "Energy", "Retail", "Studios", "Systems", "Agritech", "Ventures", "Mobility", "Learning", "Pay", "Works", "Digital", "Partners"],
];

export function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    chance: (probability: number) => next() < probability,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
  };
}

const DAY_MS = 86_400_000;

export interface DemoOptions {
  now: Date;
  reportingCurrency: string;
  customers?: number;
  days?: number;
  seed?: number;
}

export async function seedCatalog(db: Db) {
  for (const plan of PLAN_CATALOG) {
    await db
      .insert(plans)
      .values(plan)
      .onConflictDoUpdate({
        target: plans.id,
        set: { name: plan.name, tier: plan.tier, amountMinor: plan.amountMinor, currency: plan.currency, interval: plan.interval },
      });
  }
  for (const [currency, rate] of Object.entries(DEMO_FX_RATES)) {
    await db.insert(fxRates).values({ currency, rateToReporting: String(rate) }).onConflictDoNothing();
  }
}

export async function seedDemo(db: Db, options: DemoOptions): Promise<{ customers: number; subscriptions: number }> {
  const rng = createRng(options.seed ?? 42);
  const total = options.customers ?? 240;
  const days = options.days ?? 420;
  const now = options.now;
  await seedCatalog(db);
  const catalog = Object.fromEntries(PLAN_CATALOG.map((plan) => [plan.id, plan]));
  const upgradePath: Record<string, string> = {
    "starter-usd-monthly": "growth-usd-monthly",
    "growth-usd-monthly": "enterprise-usd-monthly",
    "starter-kes-monthly": "growth-kes-monthly",
  };

  const usedNames = new Set<string>();
  let subscriptionCount = 0;
  for (let index = 0; index < total; index++) {
    let name = `${rng.pick(COMPANY_PARTS[0]!)} ${rng.pick(COMPANY_PARTS[1]!)}`;
    while (usedNames.has(name)) name = `${name} ${rng.int(2, 9)}`;
    usedNames.add(name);

    const roll = rng.next();
    const provider = roll < 0.5 ? "stripe" : roll < 0.8 ? "mpesa" : "paypal";
    const startOffset = Math.floor(days * (1 - Math.sqrt(rng.next())));
    const startedAt = new Date(now.getTime() - startOffset * DAY_MS - rng.int(0, 86_000) * 1000);
    let planId =
      provider === "mpesa"
        ? rng.chance(0.7) ? "starter-kes-monthly" : "growth-kes-monthly"
        : rng.chance(0.08)
          ? "growth-usd-yearly"
          : rng.chance(0.55)
            ? "starter-usd-monthly"
            : rng.chance(0.8)
              ? "growth-usd-monthly"
              : "enterprise-usd-monthly";

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, ".");
    const [customer] = await db
      .insert(customers)
      .values({
        name,
        email: provider === "mpesa" ? null : `billing@${slug}.example`,
        phone: provider === "mpesa" ? `2547${String(10_000_000 + index * 7919).slice(-8)}` : null,
        createdAt: startedAt,
      })
      .returning({ id: customers.id });
    const customerId = customer!.id;
    const externalId = provider === "mpesa" ? `KPDEMO${String(index).padStart(5, "0")}` : `${provider === "stripe" ? "sub" : "I"}_demo_${index}`;
    subscriptionCount++;

    const churnRisk = planId.startsWith("enterprise") ? 0.012 : planId.startsWith("growth") ? 0.022 : 0.035;
    const failureRate = provider === "mpesa" ? 0.07 : 0.05;
    let periodStart = startedAt;
    let status: SubscriptionState["status"] = "active";
    let paymentIndex = 0;

    const apply = async (observedAt: Date, overrides: Partial<SubscriptionState> = {}) => {
      const plan = catalog[planId]!;
      return db.transaction((tx) =>
        applySubscriptionState(
          tx,
          {
            provider,
            externalId,
            customerId,
            planId,
            tier: plan.tier,
            status,
            amountMinor: plan.amountMinor,
            currency: plan.currency,
            interval: plan.interval,
            intervalCount: 1,
            currentPeriodStart: periodStart,
            currentPeriodEnd: addInterval(periodStart, plan.interval, 1),
            startedAt,
            observedAt,
            ...overrides,
          },
          options.reportingCurrency,
        ),
      );
    };

    const pay = async (at: Date, succeeded: boolean, subscriptionId: string) => {
      const plan = catalog[planId]!;
      paymentIndex++;
      await db.transaction((tx) =>
        recordPayment(
          tx,
          {
            provider,
            externalId: `${externalId}_p${paymentIndex}`,
            customerId,
            subscriptionId,
            amountMinor: plan.amountMinor,
            currency: plan.currency,
            status: succeeded ? "succeeded" : "failed",
            method: provider === "mpesa" ? "mpesa" : provider === "paypal" ? "paypal" : "card",
            failureCode: succeeded ? null : provider === "mpesa" ? "1" : rng.pick(["insufficient_funds", "expired_card", "card_declined"]),
            failureMessage: succeeded ? null : provider === "mpesa" ? "The balance is insufficient for the transaction" : "Payment declined",
            occurredAt: at,
          },
          options.reportingCurrency,
        ),
      );
    };

    let { subscriptionId } = await apply(startedAt);
    await pay(startedAt, true, subscriptionId);

    while (true) {
      const plan = catalog[planId]!;
      const periodEnd = addInterval(periodStart, plan.interval, 1);
      if (periodEnd > now) {
        if (rng.chance(churnRisk * 0.6)) {
          await apply(new Date(Math.min(now.getTime() - DAY_MS, periodEnd.getTime() - 3 * DAY_MS)), { cancelAtPeriodEnd: true });
        }
        break;
      }
      const months = plan.interval === "year" ? 12 : 1;
      if (rng.chance(1 - (1 - churnRisk) ** months)) {
        status = "canceled";
        await apply(periodEnd, { canceledAt: periodEnd });
        break;
      }
      if (rng.chance(failureRate)) {
        await pay(periodEnd, false, subscriptionId);
        status = "past_due";
        await apply(new Date(periodEnd.getTime() + 60_000));
        const recoveredAt = new Date(periodEnd.getTime() + rng.int(1, 6) * DAY_MS);
        if (recoveredAt > now) break;
        if (rng.chance(0.55)) {
          await pay(recoveredAt, true, subscriptionId);
          status = "active";
          periodStart = periodEnd;
          await apply(recoveredAt);
          continue;
        }
        status = "canceled";
        await apply(recoveredAt, { canceledAt: recoveredAt });
        break;
      }
      periodStart = periodEnd;
      if (upgradePath[planId] && rng.chance(0.025)) planId = upgradePath[planId]!;
      else if (planId === "growth-usd-monthly" && rng.chance(0.01)) planId = "starter-usd-monthly";
      ({ subscriptionId } = await apply(periodEnd));
      await pay(periodEnd, true, subscriptionId);
    }
  }
  return { customers: total, subscriptions: subscriptionCount };
}

export async function resetData(db: Db) {
  await db.execute(
    sql`truncate table approvals, chat_messages, chat_sessions, audit_log, mpesa_requests, payments, subscription_events, subscriptions, provider_customers, customers, webhook_events restart identity cascade`,
  );
}

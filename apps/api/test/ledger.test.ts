import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { customers, fxRates, payments, providerCustomers, subscriptionEvents, subscriptions, webhookEvents } from "../src/db/schema.js";
import { resolveCustomer } from "../src/ledger/customers.js";
import { MissingFxRateError } from "../src/ledger/fx.js";
import { processOnce } from "../src/ledger/inbox.js";
import { recordPayment } from "../src/ledger/payments.js";
import { applySubscriptionState, type SubscriptionState } from "../src/ledger/subscriptions.js";
import { resetData } from "../src/seed/demo.js";
import { createTestDb } from "./helpers.js";

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(fxRates).values({ currency: "KES", rateToReporting: "0.0077" });
});
afterAll(() => close());
beforeEach(() => resetData(db));

describe("customer resolution", () => {
  it("links provider ids and matches existing customers by email or phone", async () => {
    const fromStripe = await resolveCustomer(db, { provider: "stripe", externalId: "cus_1", name: "Amani Labs", email: "Billing@Amani.example" });
    const fromPaypal = await resolveCustomer(db, { provider: "paypal", externalId: "PAYER1", email: "billing@amani.example" });
    const again = await resolveCustomer(db, { provider: "stripe", externalId: "cus_1" });
    expect(fromPaypal).toBe(fromStripe);
    expect(again).toBe(fromStripe);

    const viaPhone = await resolveCustomer(db, { provider: "mpesa", name: "Zuri", phone: "254712345678" });
    const viaStripePhone = await resolveCustomer(db, { provider: "stripe", externalId: "cus_2", phone: "254712345678" });
    expect(viaStripePhone).toBe(viaPhone);

    expect(await db.select().from(customers)).toHaveLength(2);
    expect(await db.select().from(providerCustomers)).toHaveLength(3);
  });

  it("fills a missing email without stealing one that belongs to someone else", async () => {
    const first = await resolveCustomer(db, { provider: "mpesa", phone: "254700000001", name: "A" });
    await resolveCustomer(db, { provider: "stripe", externalId: "cus_x", email: "taken@example.com" });
    await resolveCustomer(db, { provider: "mpesa", phone: "254700000001", email: "taken@example.com" });
    const [row] = await db.select().from(customers).where(eq(customers.id, first));
    expect(row!.email).toBeNull();
  });
});

describe("subscription ledger", () => {
  const at = (day: number) => new Date(Date.UTC(2026, 0, day));
  let customerId: string;
  const state = (overrides: Partial<SubscriptionState>): SubscriptionState => ({
    provider: "stripe",
    externalId: "sub_1",
    customerId,
    tier: "Growth",
    status: "active",
    amountMinor: 10_000,
    currency: "USD",
    interval: "month",
    intervalCount: 1,
    startedAt: at(1),
    observedAt: at(1),
    ...overrides,
  });

  beforeEach(async () => {
    customerId = await resolveCustomer(db, { provider: "stripe", externalId: "cus_ledger", name: "Ledger Co" });
  });

  it("records new, expansion, contraction, churn and reactivation", async () => {
    await applySubscriptionState(db, state({ status: "incomplete", observedAt: at(1) }), "USD");
    await applySubscriptionState(db, state({ observedAt: at(2) }), "USD");
    await applySubscriptionState(db, state({ amountMinor: 15_000, observedAt: at(3) }), "USD");
    await applySubscriptionState(db, state({ amountMinor: 12_000, observedAt: at(4) }), "USD");
    await applySubscriptionState(db, state({ amountMinor: 12_000, status: "past_due", observedAt: at(5) }), "USD");
    await applySubscriptionState(db, state({ status: "canceled", observedAt: at(6), canceledAt: at(6) }), "USD");
    await applySubscriptionState(db, state({ observedAt: at(7) }), "USD");

    const events = await db.select().from(subscriptionEvents).orderBy(subscriptionEvents.id);
    expect(events.map((event) => [event.type, event.mrrDeltaMinor, event.subscriberDelta])).toEqual([
      ["new", 10_000, 1],
      ["expansion", 5_000, 0],
      ["contraction", -3_000, 0],
      ["churn", -12_000, -1],
      ["reactivation", 10_000, 1],
    ]);
    const [subscription] = await db.select().from(subscriptions);
    expect(subscription!.mrrMinor).toBe(10_000);
    expect(subscription!.canceledAt).toBeNull();
    expect(events.reduce((sum, event) => sum + event.mrrDeltaMinor, 0)).toBe(subscription!.mrrMinor);
  });

  it("ignores events older than the last applied state", async () => {
    await applySubscriptionState(db, state({ observedAt: at(5) }), "USD");
    const stale = await applySubscriptionState(db, state({ status: "canceled", observedAt: at(4) }), "USD");
    expect(stale.stale).toBe(true);
    const [subscription] = await db.select().from(subscriptions);
    expect(subscription!.status).toBe("active");
  });

  it("normalizes annual plans and converts currencies into reporting MRR", async () => {
    await applySubscriptionState(db, state({ amountMinor: 120_000, interval: "year" }), "USD");
    await applySubscriptionState(
      db,
      state({ provider: "mpesa", externalId: "KP1", amountMinor: 650_000, currency: "KES" }),
      "USD",
    );
    const rows = await db.select().from(subscriptions).orderBy(subscriptions.mrrMinor);
    expect(rows.map((row) => row.mrrMinor)).toEqual([5005, 10_000]);
  });

  it("fails loudly when an FX rate is missing", async () => {
    await expect(
      applySubscriptionState(db, state({ externalId: "sub_eur", currency: "EUR" }), "USD"),
    ).rejects.toBeInstanceOf(MissingFxRateError);
  });
});

describe("payments", () => {
  it("upgrades a failed payment to succeeded but never downgrades a success", async () => {
    const base = {
      provider: "stripe" as const,
      externalId: "in_1",
      amountMinor: 4_900,
      currency: "usd",
      method: "card" as const,
      occurredAt: new Date(),
    };
    await recordPayment(db, { ...base, status: "failed", failureCode: "card_declined" }, "USD");
    await recordPayment(db, { ...base, status: "succeeded" }, "USD");
    const late = await recordPayment(db, { ...base, status: "failed" }, "USD");
    expect(late.changed).toBe(false);
    const [payment] = await db.select().from(payments);
    expect(payment).toMatchObject({ status: "succeeded", failureCode: null, currency: "USD", amountReportingMinor: 4_900 });
  });

  it("keeps refunds as separate rows from the charge they reverse", async () => {
    const common = { provider: "stripe" as const, amountMinor: 1_000, currency: "USD", method: "card" as const, occurredAt: new Date() };
    await recordPayment(db, { ...common, externalId: "pi_1", status: "succeeded" }, "USD");
    await recordPayment(db, { ...common, externalId: "re_1", kind: "refund", status: "succeeded" }, "USD");
    expect(await db.select().from(payments)).toHaveLength(2);
  });
});

describe("webhook inbox", () => {
  const event = { provider: "stripe" as const, eventId: "evt_1", type: "test", payload: { ok: true } };

  it("processes an event once and reports duplicates", async () => {
    let calls = 0;
    const handler = async () => {
      calls++;
      return "processed" as const;
    };
    expect((await processOnce(db, event, handler)).result).toBe("processed");
    expect((await processOnce(db, event, handler)).result).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("rolls back a failed handler, records the error and allows a retry", async () => {
    const failing = await processOnce(db, event, async (tx) => {
      await tx.insert(customers).values({ name: "should roll back" });
      throw new Error("boom");
    });
    expect(failing.result).toBe("failed");
    expect(await db.select().from(customers)).toHaveLength(0);
    const [row] = await db.select().from(webhookEvents);
    expect(row).toMatchObject({ status: "failed", attempts: 1, lastError: "boom" });

    const retry = await processOnce(db, event, async () => "processed");
    expect(retry.result).toBe("processed");
    const [after] = await db.select().from(webhookEvents);
    expect(after).toMatchObject({ status: "processed", attempts: 2, lastError: null });
  });
});

import { createSign, generateKeyPairSync } from "node:crypto";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { payments, plans, subscriptionEvents, subscriptions, webhookEvents } from "../src/db/schema.js";
import { PaypalService } from "../src/providers/paypal/service.js";
import { signedMessage } from "../src/providers/paypal/signature.js";
import { StripeService } from "../src/providers/stripe/service.js";
import { resetData } from "../src/seed/demo.js";
import { createTestDb, fakeFetch, testEnv } from "./helpers.js";

const WEBHOOK_SECRET = "whsec_test_secret";
const PAYPAL_WEBHOOK_ID = "WH-TEST-123";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

let db: Db;
let close: () => Promise<void>;
let app: App;
let stripe: StripeService;
const stripeApi = fakeFetch((call) => {
  if (call.url.includes("/v1/customers/cus_1")) {
    return { body: { id: "cus_1", object: "customer", name: "Baobab Pay", email: "billing@baobab.example", phone: null } };
  }
  return undefined;
});

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  stripe = new StripeService("sk_test_dummy", WEBHOOK_SECRET, "pk_test_dummy", Stripe.createFetchHttpClient(stripeApi.impl));
  const paypalApi = fakeFetch(() => undefined);
  app = await buildApp({
    env: testEnv(),
    db,
    stripe,
    paypal: {
      service: new PaypalService("id", "secret", "sandbox", paypalApi.impl),
      fetchCertificate: async () => publicKey,
      webhookId: PAYPAL_WEBHOOK_ID,
    },
  });
});
afterAll(async () => {
  await app.close();
  await close();
});
beforeEach(async () => {
  await resetData(db);
  await db.delete(plans);
  await db.insert(plans).values({
    id: "growth-usd-monthly",
    name: "Growth",
    tier: "Growth",
    amountMinor: 14_900,
    currency: "USD",
    interval: "month",
    stripePriceId: "price_growth",
    paypalPlanId: "P-GROWTH",
  });
});

function stripeEvent(id: string, type: string, object: Record<string, unknown>, created = 1_767_225_600) {
  return { id, object: "event", type, created, api_version: "2026-11-18.endive", data: { object } };
}

async function postStripe(event: unknown, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const signature = stripe.client.webhooks.generateTestHeaderString({ payload, secret });
  return app.inject({
    method: "POST",
    url: "/webhooks/stripe",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    payload,
  });
}

function stripeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    object: "subscription",
    customer: "cus_1",
    status: "active",
    currency: "usd",
    cancel_at_period_end: false,
    start_date: 1_767_225_600,
    ended_at: null,
    metadata: {},
    items: {
      data: [
        {
          id: "si_1",
          quantity: 2,
          current_period_start: 1_767_225_600,
          current_period_end: 1_769_904_000,
          price: { id: "price_growth", unit_amount: 14_900, nickname: null, recurring: { interval: "month", interval_count: 1 } },
        },
      ],
    },
    ...overrides,
  };
}

describe("Stripe webhooks", () => {
  it("rejects a bad signature without touching the database", async () => {
    const response = await postStripe(stripeEvent("evt_bad", "customer.subscription.created", stripeSubscription()), "whsec_wrong");
    expect(response.statusCode).toBe(400);
    expect(await db.select().from(webhookEvents)).toHaveLength(0);
  });

  it("turns a subscription lifecycle into MRR movements", async () => {
    expect((await postStripe(stripeEvent("evt_1", "customer.subscription.created", stripeSubscription()))).json()).toMatchObject({
      result: "processed",
    });
    expect(stripeApi.calls.some((call) => call.url.includes("/v1/customers/cus_1"))).toBe(true);

    await postStripe(
      stripeEvent("evt_2", "customer.subscription.updated", stripeSubscription({ cancel_at_period_end: true }), 1_767_312_000),
    );
    await postStripe(
      stripeEvent("evt_3", "customer.subscription.deleted", stripeSubscription({ status: "canceled", ended_at: 1_769_904_000 }), 1_769_904_000),
    );

    const [subscription] = await db.select().from(subscriptions);
    expect(subscription).toMatchObject({ status: "canceled", tier: "Growth", planId: "growth-usd-monthly", mrrMinor: 0 });
    const events = await db.select().from(subscriptionEvents).orderBy(subscriptionEvents.id);
    expect(events.map((event) => [event.type, event.mrrDeltaMinor])).toEqual([
      ["new", 29_800],
      ["churn", -29_800],
    ]);
    expect(events[1]!.occurredAt.toISOString()).toBe("2026-02-01T00:00:00.000Z");
  });

  it("deduplicates redelivered events", async () => {
    const event = stripeEvent("evt_dup", "customer.subscription.created", stripeSubscription());
    await postStripe(event);
    const second = await postStripe(event);
    expect(second.json()).toMatchObject({ result: "duplicate" });
    expect(await db.select().from(subscriptionEvents)).toHaveLength(1);
  });

  it("records invoice payments and links them once the subscription arrives", async () => {
    const invoice = {
      id: "in_1",
      object: "invoice",
      customer: "cus_1",
      customer_email: "billing@baobab.example",
      customer_name: "Baobab Pay",
      currency: "usd",
      amount_paid: 29_800,
      amount_due: 29_800,
      attempt_count: 1,
      billing_reason: "subscription_create",
      created: 1_767_225_600,
      next_payment_attempt: null,
      status_transitions: { paid_at: 1_767_225_660 },
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
    };
    await postStripe(stripeEvent("evt_inv", "invoice.paid", invoice));
    let [payment] = await db.select().from(payments);
    expect(payment).toMatchObject({ status: "succeeded", subscriptionId: null, amountMinor: 29_800, method: "card" });

    await postStripe(stripeEvent("evt_sub", "customer.subscription.created", stripeSubscription()));
    [payment] = await db.select().from(payments);
    const [subscription] = await db.select().from(subscriptions);
    expect(payment!.subscriptionId).toBe(subscription!.id);
  });

  it("only records payment intents that RevAgent created for one-time payments", async () => {
    const intent = (id: string, metadata: Record<string, string>) => ({
      id,
      object: "payment_intent",
      amount: 5_000,
      amount_received: 5_000,
      currency: "usd",
      customer: null,
      receipt_email: null,
      description: "Top-up",
      metadata,
      last_payment_error: null,
    });
    expect((await postStripe(stripeEvent("evt_pi1", "payment_intent.succeeded", intent("pi_invoice", {})))).json()).toMatchObject({
      result: "ignored",
    });
    await postStripe(stripeEvent("evt_pi2", "payment_intent.succeeded", intent("pi_one", { revagent_kind: "one_time" })));
    const rows = await db.select().from(payments);
    expect(rows.map((row) => row.externalId)).toEqual(["pi_one"]);
  });

  it("records refunds and disputes as their own rows", async () => {
    await postStripe(
      stripeEvent("evt_re", "refund.created", {
        id: "re_1",
        object: "refund",
        amount: 1_000,
        currency: "usd",
        status: "succeeded",
        payment_intent: "pi_unknown",
        charge: "ch_1",
        created: 1_767_225_600,
        reason: "requested_by_customer",
      }),
    );
    await postStripe(
      stripeEvent("evt_dp", "charge.dispute.created", {
        id: "dp_1",
        object: "dispute",
        amount: 2_000,
        currency: "usd",
        status: "needs_response",
        payment_intent: "pi_unknown",
        reason: "fraudulent",
        created: 1_767_225_600,
      }),
    );
    const rows = await db.select().from(payments).orderBy(payments.kind);
    expect(rows.map((row) => [row.kind, row.status])).toEqual([
      ["refund", "succeeded"],
      ["dispute", "pending"],
    ]);
  });
});

function signPaypal(body: string, transmissionId = "tx-1", transmissionTime = "2026-01-01T00:00:00Z") {
  const signer = createSign("RSA-SHA256");
  signer.update(signedMessage(transmissionId, transmissionTime, PAYPAL_WEBHOOK_ID, Buffer.from(body)));
  return {
    "content-type": "application/json",
    "paypal-transmission-id": transmissionId,
    "paypal-transmission-time": transmissionTime,
    "paypal-transmission-sig": signer.sign(privateKey, "base64"),
    "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
    "paypal-auth-algo": "SHA256withRSA",
  };
}

const paypalSubscription = (status: string, updated: string, extra: Record<string, unknown> = {}) => ({
  id: "I-SUB1",
  status,
  plan_id: "P-GROWTH",
  quantity: "1",
  start_time: "2026-01-01T00:00:00Z",
  status_update_time: updated,
  subscriber: { email_address: "ops@kilima.example", payer_id: "PAYER1", name: { given_name: "Kilima", surname: "Foods" } },
  billing_info: { next_billing_time: "2026-02-01T00:00:00Z", failed_payments_count: 0 },
  ...extra,
});

async function postPaypal(event: unknown, tamper = false) {
  const body = JSON.stringify(event);
  const headers = signPaypal(body);
  return app.inject({ method: "POST", url: "/webhooks/paypal", headers, payload: tamper ? body.replace("Kilima", "Evil") : body });
}

describe("PayPal webhooks", () => {
  it("verifies the signature over the exact raw body", async () => {
    const event = {
      id: "WH-1",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-01-01T00:00:00Z",
      resource: paypalSubscription("ACTIVE", "2026-01-01T00:00:00Z"),
    };
    expect((await postPaypal(event, true)).statusCode).toBe(400);
    expect((await postPaypal(event)).statusCode).toBe(200);
    const [subscription] = await db.select().from(subscriptions);
    expect(subscription).toMatchObject({ provider: "paypal", status: "active", mrrMinor: 14_900, tier: "Growth" });
  });

  it("marks a subscription past due after a failed payment and churns it on cancellation", async () => {
    await postPaypal({
      id: "WH-A",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-01-01T00:00:00Z",
      resource: paypalSubscription("ACTIVE", "2026-01-01T00:00:00Z"),
    });
    await postPaypal({
      id: "WH-B",
      event_type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
      create_time: "2026-02-01T00:00:00Z",
      resource: paypalSubscription("ACTIVE", "2026-02-01T00:00:00Z", {
        billing_info: { next_billing_time: "2026-02-01T00:00:00Z", failed_payments_count: 1 },
      }),
    });
    let [subscription] = await db.select().from(subscriptions);
    expect(subscription!.status).toBe("past_due");

    await postPaypal({
      id: "WH-C",
      event_type: "BILLING.SUBSCRIPTION.CANCELLED",
      create_time: "2026-02-05T00:00:00Z",
      resource: paypalSubscription("CANCELLED", "2026-02-05T00:00:00Z"),
    });
    [subscription] = await db.select().from(subscriptions);
    expect(subscription).toMatchObject({ status: "canceled", mrrMinor: 0 });
  });

  it("records sale payments against the subscription and refunds against the sale", async () => {
    await postPaypal({
      id: "WH-S",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-01-01T00:00:00Z",
      resource: paypalSubscription("ACTIVE", "2026-01-01T00:00:00Z"),
    });
    await postPaypal({
      id: "WH-P",
      event_type: "PAYMENT.SALE.COMPLETED",
      create_time: "2026-01-01T00:01:00Z",
      resource: {
        id: "SALE-1",
        state: "completed",
        amount: { total: "149.00", currency: "USD" },
        billing_agreement_id: "I-SUB1",
        create_time: "2026-01-01T00:01:00Z",
      },
    });
    await postPaypal({
      id: "WH-R",
      event_type: "PAYMENT.SALE.REFUNDED",
      create_time: "2026-01-03T00:00:00Z",
      resource: { id: "REF-1", sale_id: "SALE-1", amount: { total: "49.00", currency: "USD" }, create_time: "2026-01-03T00:00:00Z" },
    });
    const rows = await db.select().from(payments).orderBy(payments.kind);
    const [subscription] = await db.select().from(subscriptions);
    expect(rows.map((row) => [row.kind, row.amountMinor, row.subscriptionId])).toEqual([
      ["charge", 14_900, subscription!.id],
      ["refund", 4_900, subscription!.id],
    ]);
  });
});

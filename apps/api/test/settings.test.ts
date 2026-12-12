import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type App, type AppDeps } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { query } from "../src/db/rows.js";
import { settings } from "../src/db/schema.js";
import { seedDemo } from "../src/seed/demo.js";
import { SecretBox } from "../src/settings/secret-box.js";
import { auth, createTestDb, testEnv } from "./helpers.js";

const KEY = randomBytes(32).toString("hex");

describe("SecretBox", () => {
  const box = SecretBox.fromString(KEY);

  it("round-trips and binds ciphertext to its field", () => {
    const sealed = box.seal("sk_test_123", "stripe.secretKey");
    expect(sealed).not.toContain("sk_test_123");
    expect(box.open(sealed, "stripe.secretKey")).toBe("sk_test_123");
    expect(() => box.open(sealed, "paypal.clientSecret")).toThrow();
  });

  it("rejects tampered ciphertext and short keys", () => {
    const [version, iv, tag, ciphertext] = box.seal("secret", "ctx").split(":");
    const flipped = Buffer.from(ciphertext!, "base64");
    flipped[0]! ^= 1;
    expect(() => box.open([version, iv, tag, flipped.toString("base64")].join(":"), "ctx")).toThrow();
    expect(() => SecretBox.fromString("abcd")).toThrow();
  });
});

let db: Db;
let close: () => Promise<void>;
let app: App;
let deps: AppDeps;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await seedDemo(db, { now: new Date("2026-06-15T12:00:00Z"), reportingCurrency: "USD", customers: 40, days: 200, seed: 3 });
  deps = { env: testEnv({ SETTINGS_ENCRYPTION_KEY: KEY }), db };
  app = await buildApp(deps);
});
afterAll(async () => {
  await app.close();
  await close();
});

const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });

describe("provider settings", () => {
  const stripeKeys = {
    publishableKey: "pk_test_abc123",
    secretKey: "sk_test_supersecretvalue9876",
    webhookSecret: "whsec_signingsecret5555",
  };

  it("refuses to store keys without an encryption key", async () => {
    const bare = await buildApp({ env: testEnv(), db });
    const response = await bare.inject({ method: "PUT", url: "/api/settings/providers/stripe", headers: auth, payload: stripeKeys });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/SETTINGS_ENCRYPTION_KEY/);
    await bare.close();
  });

  it("validates key formats", async () => {
    const response = await call("PUT", "/api/settings/providers/stripe", { ...stripeKeys, secretKey: "pk_live_wrong" });
    expect(response.statusCode).toBe(400);
  });

  it("connects Stripe without a restart and never returns or stores secrets in plain text", async () => {
    const response = await call("PUT", "/api/settings/providers/stripe", stripeKeys);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("supersecretvalue");
    expect(response.json()).toMatchObject({ connected: true, source: "settings" });
    const secret = response.json().fields.find((field: { name: string }) => field.name === "secretKey");
    expect(secret).toMatchObject({ value: null, masked: "sk_test_••••9876" });

    const [row] = await db.select().from(settings).where(sql`${settings.key} = 'provider:stripe'`);
    expect(JSON.stringify(row!.value)).not.toContain("supersecretvalue");
    expect(deps.stripe?.publishableKey).toBe("pk_test_abc123");

    const plans = await app.inject({ method: "GET", url: "/api/public/plans" });
    expect(plans.json().keys.stripePublishableKey).toBe("pk_test_abc123");
  });

  it("keeps a saved secret when the form leaves it blank", async () => {
    await call("PUT", "/api/settings/providers/stripe", { publishableKey: "pk_test_changed", secretKey: "", webhookSecret: null });
    const view = (await call("GET", "/api/settings")).json();
    const stripe = view.providers.find((provider: { provider: string }) => provider.provider === "stripe");
    expect(stripe.fields.find((field: { name: string }) => field.name === "secretKey").masked).toBe("sk_test_••••9876");
    expect(deps.stripe?.publishableKey).toBe("pk_test_changed");
  });

  it("disconnects a provider", async () => {
    const response = await call("DELETE", "/api/settings/providers/stripe");
    expect(response.json()).toMatchObject({ connected: false, source: null });
    expect(deps.stripe).toBeUndefined();
  });

  it("generates a secret M-Pesa callback URL and starts accepting callbacks on it", async () => {
    const response = await call("PUT", "/api/settings/providers/mpesa", {
      environment: "sandbox",
      consumerKey: "consumer-key",
      consumerSecret: "consumer-secret",
      shortcode: "174379",
      passkey: "passkey",
      transactionType: "CustomerPayBillOnline",
      allowedIps: "",
    });
    expect(response.statusCode).toBe(200);
    const stk = response.json().webhooks[0].url as string;
    const token = /\/webhooks\/mpesa\/([0-9a-f]+)\/stk$/.exec(stk)![1]!;
    expect(token.length).toBeGreaterThanOrEqual(24);

    const ok = await app.inject({ method: "POST", url: `/webhooks/mpesa/${token}/c2b/validation`, payload: {} });
    expect(ok.statusCode).toBe(200);
    const wrong = await app.inject({ method: "POST", url: `/webhooks/mpesa/${"0".repeat(token.length)}/c2b/validation`, payload: {} });
    expect(wrong.statusCode).toBe(404);
  });
});

describe("currency settings", () => {
  const ledgerTotals = async () => {
    const [row] = await query<{ events: unknown; subscriptions: unknown; payments: unknown }>(
      db,
      sql`select (select sum(mrr_delta_minor) from subscription_events) as events,
                 (select sum(mrr_minor) from subscriptions) as subscriptions,
                 (select sum(amount_reporting_minor) from payments) as payments`,
    );
    return { events: Number(row!.events), subscriptions: Number(row!.subscriptions), payments: Number(row!.payments) };
  };

  it("lists the reporting currency and the currencies in use", async () => {
    const view = (await call("GET", "/api/settings/currencies")).json();
    expect(view.reporting).toBe("USD");
    expect(view.currencies.map((item: { currency: string }) => item.currency)).toEqual(["USD", "KES"]);
    expect(view.currencies[1]).toMatchObject({ name: "Kenyan Shilling", rateToReporting: 0.0077 });
  });

  it("adds and removes a currency but protects ones in use", async () => {
    expect((await call("PUT", "/api/settings/currencies/ABC", { rateToReporting: 1 })).statusCode).toBe(400);
    expect((await call("PUT", "/api/settings/currencies/eur", { rateToReporting: 1.08 })).statusCode).toBe(200);
    expect((await call("DELETE", "/api/settings/currencies/KES")).json().error).toMatch(/is used by/);
    expect((await call("DELETE", "/api/settings/currencies/USD")).statusCode).toBe(400);
    const after = (await call("DELETE", "/api/settings/currencies/EUR")).json();
    expect(after.currencies.map((item: { currency: string }) => item.currency)).toEqual(["USD", "KES"]);
  });

  it("restates the whole ledger when the reporting currency changes, and back", async () => {
    const before = await ledgerTotals();
    const usdSummary = (await call("GET", "/api/metrics/summary")).json();

    expect((await call("PUT", "/api/settings/reporting-currency", { currency: "GBP" })).statusCode).toBe(400);
    const switched = await call("PUT", "/api/settings/reporting-currency", { currency: "kes" });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().currencies[1]).toMatchObject({ currency: "USD" });
    expect(switched.json().currencies[1].rateToReporting).toBeCloseTo(1 / 0.0077, 6);

    const inKes = await ledgerTotals();
    expect(inKes.events).toBe(inKes.subscriptions);
    expect(inKes.payments / before.payments).toBeCloseTo(1 / 0.0077, 2);
    const kesSummary = (await call("GET", "/api/metrics/summary")).json();
    expect(kesSummary.currency).toBe("KES");
    expect(kesSummary.mrr / usdSummary.mrr).toBeCloseTo(1 / 0.0077, 1);

    await call("PUT", "/api/settings/reporting-currency", { currency: "USD" });
    const back = await ledgerTotals();
    expect(back.events).toBe(back.subscriptions);
    expect(Math.abs(back.payments - before.payments)).toBeLessThanOrEqual(1_000);
    expect((await call("GET", "/api/metrics/summary")).json().mrr).toBeCloseTo(usdSummary.mrr, 0);
  });
});

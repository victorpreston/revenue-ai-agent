import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { fxRates, mpesaRequests, payments, subscriptionEvents, subscriptions } from "../src/db/schema.js";
import { addInterval, enforceMpesaDunning } from "../src/providers/mpesa/billing.js";
import { MpesaClient } from "../src/providers/mpesa/client.js";
import { darajaTimestamp } from "../src/providers/mpesa/format.js";
import { MpesaGateway } from "../src/providers/mpesa/gateway.js";
import { resetData, seedCatalog } from "../src/seed/demo.js";
import { createTestDb, fakeFetch, MPESA_TOKEN, silentLogger, testEnv, type FakeCall } from "./helpers.js";

let db: Db;
let close: () => Promise<void>;
let app: App;
let gateway: MpesaGateway;
let queryResult: { status?: number; body: unknown };
let checkoutCounter = 0;
let darajaCalls: FakeCall[];
const paidAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const daraja = fakeFetch((call) => {
    if (call.url.includes("/oauth/v1/generate")) return { body: { access_token: "token", expires_in: "3599" } };
    if (call.url.endsWith("/mpesa/stkpush/v1/processrequest")) {
      checkoutCounter++;
      return {
        body: {
          MerchantRequestID: `M-${checkoutCounter}`,
          CheckoutRequestID: `ws_CO_150120261430${String(checkoutCounter).padStart(6, "0")}`,
          ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing",
          CustomerMessage: "Success. Request accepted for processing",
        },
      };
    }
    if (call.url.endsWith("/mpesa/stkpushquery/v1/query")) return queryResult;
    return undefined;
  });
  darajaCalls = daraja.calls;
  const env = testEnv({
    MPESA_CONSUMER_KEY: "key",
    MPESA_CONSUMER_SECRET: "secret",
    MPESA_SHORTCODE: "174379",
    MPESA_PASSKEY: "passkey",
    MPESA_CALLBACK_TOKEN: MPESA_TOKEN,
    MPESA_ALLOWED_IPS: "127.0.0.1",
  });
  const client = new MpesaClient(
    {
      environment: "sandbox",
      consumerKey: "key",
      consumerSecret: "secret",
      shortcode: "174379",
      passkey: "passkey",
      transactionType: "CustomerPayBillOnline",
      callbackBaseUrl: env.PUBLIC_BASE_URL,
    },
    daraja.impl,
  );
  gateway = new MpesaGateway(db, client, { token: MPESA_TOKEN, allowedIps: ["127.0.0.1"] }, () => "USD", silentLogger);
  app = await buildApp({ env, db, mpesa: gateway });
});
afterAll(async () => {
  await app.close();
  await close();
});
beforeEach(async () => {
  await resetData(db);
  await seedCatalog(db);
  queryResult = { body: { ResponseCode: "0", ResultCode: "0", ResultDesc: "The service request is processed successfully." } };
  darajaCalls.length = 0;
});

async function checkout(phone = "0712345678") {
  const response = await app.inject({
    method: "POST",
    url: "/api/public/checkout/mpesa",
    payload: { planId: "starter-kes-monthly", name: "Wanjiku Mwangi", phone },
    remoteAddress: `10.0.0.${checkoutCounter % 250}`,
  });
  return response;
}

function stkCallback(checkoutRequestId: string, resultCode: number, amount = 6500, receipt = "SAB1CD2EF3") {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: "M-1",
        CheckoutRequestID: checkoutRequestId,
        ResultCode: resultCode,
        ResultDesc: resultCode === 0 ? "The service request is processed successfully." : "Request cancelled by user",
        ...(resultCode === 0
          ? {
              CallbackMetadata: {
                Item: [
                  { Name: "Amount", Value: amount },
                  { Name: "MpesaReceiptNumber", Value: receipt },
                  { Name: "TransactionDate", Value: Number(darajaTimestamp(paidAt)) },
                  { Name: "PhoneNumber", Value: 254712345678 },
                ],
              },
            }
          : {}),
      },
    },
  };
}

const postCallback = (path: string, payload: Record<string, unknown>, token = MPESA_TOKEN, ip = "127.0.0.1") =>
  app.inject({ method: "POST", url: `/webhooks/mpesa/${token}${path}`, payload, remoteAddress: ip });

describe("M-Pesa checkout", () => {
  it("sends a correctly formed STK push and creates an incomplete subscription", async () => {
    const response = await checkout("+254 712 345 678");
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.reference).toMatch(/^KP[A-Z0-9]{8}$/);

    const push = darajaCalls.find((call) => call.url.endsWith("/processrequest"))!;
    expect(push.headers.Authorization).toBe("Bearer token");
    expect(push.body).toMatchObject({
      BusinessShortCode: "174379",
      TransactionType: "CustomerPayBillOnline",
      Amount: 6500,
      PartyA: "254712345678",
      PartyB: "174379",
      PhoneNumber: "254712345678",
      AccountReference: body.reference,
      CallBackURL: `https://api.revagent.test/webhooks/mpesa/${MPESA_TOKEN}/stk`,
    });
    const timestamp = (push.body as { Timestamp: string }).Timestamp;
    expect((push.body as { Password: string }).Password).toBe(Buffer.from(`174379passkey${timestamp}`).toString("base64"));

    const [subscription] = await db.select().from(subscriptions);
    expect(subscription).toMatchObject({ status: "incomplete", mrrMinor: 0, currency: "KES" });
  });

  it("rejects non-Kenyan numbers and a second push while one is waiting", async () => {
    expect((await checkout("+1 415 555 0100")).statusCode).toBe(400);
    expect((await checkout()).statusCode).toBe(200);
    expect((await checkout()).statusCode).toBe(409);
  });

  it("activates the subscription only after the STK query confirms the callback", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    const response = await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    expect(response.json()).toEqual({ ResultCode: 0, ResultDesc: "Accepted" });
    expect(darajaCalls.some((call) => call.url.endsWith("/stkpushquery/v1/query"))).toBe(true);

    const [subscription] = await db.select().from(subscriptions);
    expect(subscription).toMatchObject({ status: "active", mrrMinor: 5005 });
    expect(subscription!.currentPeriodEnd!.toISOString()).toBe(addInterval(paidAt, "month", 1).toISOString());
    const [payment] = await db.select().from(payments);
    expect(payment).toMatchObject({ externalId: "SAB1CD2EF3", status: "succeeded", method: "mpesa", amountMinor: 650_000 });

    const status = await app.inject({ method: "GET", url: `/api/public/checkout/mpesa/${checkoutRequestId}` });
    expect(status.json().status).toBe("succeeded");

    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    expect(await db.select().from(payments)).toHaveLength(1);
    expect(await db.select().from(subscriptionEvents)).toHaveLength(1);
  });

  it("treats a success callback the query contradicts as failed", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    queryResult = { body: { ResponseCode: "0", ResultCode: "1032", ResultDesc: "Request cancelled by user" } };
    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    const [request] = await db.select().from(mpesaRequests);
    expect(request!.status).toBe("canceled");
    const [subscription] = await db.select().from(subscriptions);
    expect(subscription!.status).toBe("incomplete");
  });

  it("leaves the request pending when M-Pesa is still processing", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    queryResult = { status: 500, body: { errorCode: "500.001.1001", errorMessage: "The transaction is being processed" } };
    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    const [request] = await db.select().from(mpesaRequests);
    expect(request!.status).toBe("pending");
  });

  it("rejects an amount that differs from the request", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    await postCallback("/stk", stkCallback(checkoutRequestId, 0, 1));
    const [request] = await db.select().from(mpesaRequests);
    expect(request!.status).toBe("failed");
    expect(request!.resultDesc).toMatch(/Amount mismatch/);
  });

  it("records a cancelled prompt without activating anything", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    await postCallback("/stk", stkCallback(checkoutRequestId, 1032));
    const [payment] = await db.select().from(payments);
    expect(payment).toMatchObject({ status: "canceled", failureCode: "1032" });
  });

  it("hides callback routes behind the token and the IP allowlist", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    expect((await postCallback("/stk", stkCallback(checkoutRequestId, 0), "wrong-token-wrong-token-wrong")).statusCode).toBe(404);
    expect((await postCallback("/stk", stkCallback(checkoutRequestId, 0), MPESA_TOKEN, "203.0.113.9")).statusCode).toBe(403);
    const [request] = await db.select().from(mpesaRequests);
    expect(request!.status).toBe("pending");
  });
});

describe("M-Pesa reconciliation and renewals", () => {
  it("settles stale requests by query and times out ones that never finish", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    const later = new Date(Date.now() + 2 * 60_000);
    queryResult = { status: 500, body: { errorCode: "500.001.1001", errorMessage: "The transaction is being processed" } };
    expect(await gateway.reconcilePending(later)).toEqual({ checked: 1, settled: 0 });

    const muchLater = new Date(Date.now() + 20 * 60_000);
    expect(await gateway.reconcilePending(muchLater)).toEqual({ checked: 1, settled: 1 });
    const [request] = await db.select().from(mpesaRequests).where(eq(mpesaRequests.checkoutRequestId, checkoutRequestId));
    expect(request!.status).toBe("timeout");
  });

  it("renews from a paybill payment that quotes the subscription reference, once", async () => {
    const { checkoutRequestId, reference } = (await checkout()).json();
    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    const [before] = await db.select().from(subscriptions);

    const confirmation = {
      TransactionType: "Pay Bill",
      TransID: "SAB9XYZ123",
      TransTime: darajaTimestamp(new Date(paidAt.getTime() + 20 * 86_400_000)),
      TransAmount: "6500.00",
      BusinessShortCode: "174379",
      BillRefNumber: reference.toLowerCase(),
      MSISDN: "254712345678",
      FirstName: "Wanjiku",
    };
    expect((await postCallback("/c2b/confirmation", confirmation)).json()).toEqual({ ResultCode: 0, ResultDesc: "Success" });
    await postCallback("/c2b/confirmation", confirmation);

    const [after] = await db.select().from(subscriptions);
    expect(after!.currentPeriodEnd!.getTime()).toBeGreaterThan(before!.currentPeriodEnd!.getTime());
    expect(after!.currentPeriodEnd!.toISOString()).toBe(addInterval(paidAt, "month", 2).toISOString());
    expect(await db.select().from(payments)).toHaveLength(2);
  });

  it("moves unpaid subscriptions to past due, then churns them after the grace period", async () => {
    const { checkoutRequestId } = (await checkout()).json();
    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    const [subscription] = await db.select().from(subscriptions);
    const periodEnd = subscription!.currentPeriodEnd!;

    const dayAfter = new Date(periodEnd.getTime() + 86_400_000);
    expect(await enforceMpesaDunning(db, dayAfter, 7, "USD")).toEqual({ pastDue: 1, canceled: 0 });
    expect(await enforceMpesaDunning(db, dayAfter, 7, "USD")).toEqual({ pastDue: 0, canceled: 0 });
    const weekAfter = new Date(periodEnd.getTime() + 8 * 86_400_000);
    expect(await enforceMpesaDunning(db, weekAfter, 7, "USD")).toEqual({ pastDue: 0, canceled: 1 });

    const events = await db.select().from(subscriptionEvents).orderBy(subscriptionEvents.id);
    expect(events.map((event) => event.type)).toEqual(["new", "churn"]);
  });

  it("refuses checkout when the KES rate is missing instead of guessing", async () => {
    await db.delete(fxRates);
    const { checkoutRequestId } = (await checkout()).json();
    await postCallback("/stk", stkCallback(checkoutRequestId, 0));
    const [request] = await db.select().from(mpesaRequests);
    expect(request!.status).toBe("pending");
  });
});

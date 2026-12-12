import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { ChatModel, ModelRequest, ModelResponse } from "../src/agent/model.js";
import type { Db } from "../src/db/client.js";
import { approvals, chatMessages, mpesaRequests, subscriptions } from "../src/db/schema.js";
import { query } from "../src/db/rows.js";
import { MpesaClient } from "../src/providers/mpesa/client.js";
import { MpesaGateway } from "../src/providers/mpesa/gateway.js";
import { seedDemo } from "../src/seed/demo.js";
import { auth, createTestDb, fakeFetch, MPESA_TOKEN, silentLogger, sseEvents, testEnv } from "./helpers.js";

const NOW = new Date("2026-06-15T12:00:00Z");

class ScriptedModel implements ChatModel {
  readonly name = "scripted";
  readonly requests: ModelRequest[] = [];
  constructor(private readonly script: ((request: ModelRequest) => ModelResponse)[]) {}
  async respond(request: ModelRequest): Promise<ModelResponse> {
    const { onText: _onText, signal, ...rest } = request;
    this.requests.push({ ...structuredClone(rest), signal } as unknown as ModelRequest);
    const next = this.script.shift();
    if (!next) throw new Error("Script exhausted");
    const response = next(request);
    if (response.text) request.onText(response.text);
    return response;
  }
}

let db: Db;
let close: () => Promise<void>;
let model: ScriptedModel;
let app: App;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await seedDemo(db, { now: NOW, reportingCurrency: "USD", customers: 70, days: 300, seed: 7 });
  const daraja = fakeFetch((call) => {
    if (call.url.includes("/oauth/")) return { body: { access_token: "t", expires_in: 3599 } };
    if (call.url.endsWith("/processrequest")) {
      return {
        body: {
          MerchantRequestID: "M-9",
          CheckoutRequestID: "ws_CO_150620261200000009",
          ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing",
        },
      };
    }
    return undefined;
  });
  const env = testEnv({
    MPESA_CONSUMER_KEY: "k",
    MPESA_CONSUMER_SECRET: "s",
    MPESA_SHORTCODE: "174379",
    MPESA_PASSKEY: "p",
    MPESA_CALLBACK_TOKEN: MPESA_TOKEN,
  });
  const gateway = new MpesaGateway(
    db,
    new MpesaClient(
      {
        environment: "sandbox",
        consumerKey: "k",
        consumerSecret: "s",
        shortcode: "174379",
        passkey: "p",
        transactionType: "CustomerPayBillOnline",
        callbackBaseUrl: env.PUBLIC_BASE_URL,
      },
      daraja.impl,
    ),
    { token: MPESA_TOKEN, allowedIps: [] },
    () => "USD",
    silentLogger,
  );
  model = new ScriptedModel([]);
  app = await buildApp({ env, db, mpesa: gateway, model, now: () => NOW });
});
afterAll(async () => {
  await app.close();
  await close();
});

const get = (url: string) => app.inject({ method: "GET", url, headers: auth });

describe("auth", () => {
  it("requires the admin token for dashboard APIs but not for health or public checkout", async () => {
    expect((await app.inject({ method: "GET", url: "/api/metrics/summary" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/metrics/summary", headers: { authorization: "Bearer nope" } })).statusCode,
    ).toBe(401);
    expect((await get("/api/metrics/summary")).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/public/plans" })).statusCode).toBe(200);
  });

  it("validates query strings", async () => {
    expect((await get("/api/metrics/mrr-trend?months=99")).statusCode).toBe(400);
  });
});

describe("analytics on seeded data", () => {
  it("keeps the summary, the ledger and the subscriptions table in agreement", async () => {
    const summary = (await get("/api/metrics/summary")).json();
    const [row] = await query<{ mrr: unknown; subscribers: unknown }>(
      db,
      sql`select sum(mrr_minor) as mrr, count(*) filter (where mrr_minor > 0) as subscribers from subscriptions`,
    );
    expect(summary.mrr).toBeCloseTo(Number(row!.mrr) / 100, 2);
    expect(summary.subscribers).toBe(Number(row!.subscribers));
    expect(summary.mrr).toBeGreaterThan(0);
    expect(summary.arr).toBeCloseTo(summary.mrr * 12, 1);

    const delta = summary.newMrr + summary.expansionMrr - summary.contractedMrr - summary.churnedMrr;
    expect(summary.mrrPrev + delta).toBeCloseTo(summary.mrr, 1);
  });

  it("ends the MRR trend at the current MRR and reports outflows as negatives", async () => {
    const [summary, trend] = await Promise.all([get("/api/metrics/summary"), get("/api/metrics/mrr-trend?months=6")]);
    const months = trend.json();
    expect(months).toHaveLength(6);
    expect(months.at(-1).total).toBeCloseTo(summary.json().mrr, 1);
    expect(months.every((month: { churned: number; contraction: number }) => month.churned <= 0 && month.contraction <= 0)).toBe(true);
    expect(months.map((month: { month: string }) => month.month)).toEqual(["Jan", "Feb", "Mar", "Apr", "May", "Jun"]);
  });

  it("splits MRR by tier with shares that add up", async () => {
    const tiers = (await get("/api/metrics/tier-breakdown")).json();
    expect(tiers.length).toBeGreaterThan(1);
    const pct = tiers.reduce((sum: number, tier: { pct: number }) => sum + tier.pct, 0);
    expect(pct).toBeGreaterThanOrEqual(98);
    expect(pct).toBeLessThanOrEqual(102);
  });

  it("produces a forecast with ordered prediction intervals", async () => {
    const { data, stats } = (await get("/api/forecast/mrr")).json();
    expect(stats.historyDays).toBeGreaterThan(100);
    expect(stats.ci95.low).toBeLessThanOrEqual(stats.ci80.low);
    expect(stats.ci80.low).toBeLessThanOrEqual(stats.p90);
    expect(stats.p90).toBeLessThanOrEqual(stats.ci80.high);
    expect(data.filter((point: { p50: number | null }) => point.p50 !== null)).toHaveLength(3);
  });

  it("returns every insight endpoint in the shape the dashboard renders", async () => {
    const [risk, anomalies, signals, churn, cohorts, growth, segments, alerts, digest, providers] = await Promise.all(
      [
        "/api/metrics/at-risk-accounts",
        "/api/insights/anomalies",
        "/api/insights/signals",
        "/api/insights/churn-signals",
        "/api/insights/cohort-retention",
        "/api/insights/growth-opportunities",
        "/api/insights/segment-health",
        "/api/insights/operational-alerts",
        "/api/insights/weekly-digest",
        "/api/metrics/revenue-by-provider?days=90",
      ].map(async (url) => {
        const response = await get(url);
        expect(response.statusCode, url).toBe(200);
        return response.json();
      }),
    );
    for (const account of risk) {
      expect(account).toMatchObject({ id: expect.any(String), name: expect.any(String), riskScore: expect.any(Number), signals: expect.any(Array) });
      expect(account.riskScore).toBeGreaterThanOrEqual(20);
    }
    expect(risk.map((account: { riskScore: number }) => account.riskScore)).toEqual(
      [...risk.map((account: { riskScore: number }) => account.riskScore)].sort((a, b) => b - a),
    );
    for (const anomaly of anomalies) expect(["critical", "high", "medium", "low"]).toContain(anomaly.severity);
    expect(signals).toHaveLength(4);
    for (const signal of churn) expect(signal.accounts).toBeGreaterThan(0);
    expect(cohorts).toHaveLength(5);
    expect(cohorts.at(-1).m1).not.toBeNull();
    expect(cohorts.at(-1).m2).toBeNull();
    for (const cohort of cohorts) {
      const values = [cohort.m1, cohort.m2, cohort.m3, cohort.m4, cohort.m5].filter((value) => value !== null);
      expect(values).toEqual([...values].sort((a, b) => b - a));
    }
    for (const opportunity of growth) expect(opportunity.readiness).toBeLessThanOrEqual(95);
    expect(segments.length).toBeGreaterThan(0);
    expect(alerts).toHaveLength(4);
    expect(digest.highlights.length).toBe(3);
    expect(providers.map((row: { provider: string }) => row.provider).sort()).toEqual(["mpesa", "paypal", "stripe"]);
  });
});

describe("chat agent", () => {
  it("streams steps, a chart and the answer, and stores the conversation", async () => {
    model.requests.length = 0;
    model["script"].push(
      () => ({ text: "", toolCalls: [{ id: "t1", name: "get_mrr_trend", input: { months: 3 } }] }),
      (request) => {
        const result = request.turns.at(-1);
        expect(result?.role).toBe("tool");
        return { text: "MRR grew over the last three months.", toolCalls: [] };
      },
    );
    const response = await app.inject({
      method: "POST",
      url: "/api/chat",
      headers: auth,
      payload: { message: "How is MRR trending?", session_id: "session-trend-1" },
    });
    expect(response.headers["content-type"]).toContain("text/event-stream");
    const events = sseEvents(response.body);
    const types = events.map((event) => event.type);
    expect(types[0]).toBe("step");
    expect(types).toContain("chart");
    expect(types.at(-1)).toBe("done");
    expect(events.filter((event) => event.type === "token").map((event) => event.content).join("")).toBe(
      "MRR grew over the last three months.",
    );
    expect(events.find((event) => event.type === "chart")).toMatchObject({ chartType: "line", xKey: "month", yKeys: ["total"] });

    const toolSpecNames = model.requests[0]!.tools.map((tool) => tool.name);
    expect(toolSpecNames).toContain("propose_actions");
    expect(model.requests[0]!.tools.every((tool) => tool.inputSchema.type === "object" && !("$schema" in tool.inputSchema))).toBe(true);

    const history = (await get("/api/chat/sessions/session-trend-1/messages")).json();
    expect(history.messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant"]);
    const sessions = (await get("/api/chat/sessions")).json();
    expect(sessions[0]).toMatchObject({ session_id: "session-trend-1", title: "How is MRR trending?" });
  });

  it("does not cancel the model call once the request body has been read", async () => {
    model["script"].push((request) => {
      expect(request.signal?.aborted).toBe(false);
      return { text: "Still listening.", toolCalls: [] };
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ message: "Are you there?", session_id: "session-signal-1" }),
    });
    expect(sseEvents(await response.text()).some((event) => event.type === "token")).toBe(true);
  });

  it("returns tool errors to the model instead of failing the chat", async () => {
    model["script"].push(
      () => ({ text: "", toolCalls: [{ id: "bad", name: "get_mrr_trend", input: { months: 500 } }] }),
      (request) => {
        const results = request.turns.at(-1);
        expect(results).toMatchObject({ role: "tool", results: [{ id: "bad", isError: true }] });
        return { text: "I could not get that range.", toolCalls: [] };
      },
    );
    const response = await app.inject({
      method: "POST",
      url: "/api/chat",
      headers: auth,
      payload: { message: "Show 500 months", session_id: "session-errors-1" },
    });
    expect(sseEvents(response.body).some((event) => event.type === "error")).toBe(false);
  });

  it("validates proposed actions, waits for approval, then executes exactly once", async () => {
    const [subscription] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.provider, "mpesa"))
      .limit(1);
    model["script"].push(
      () => ({
        text: "",
        toolCalls: [
          {
            id: "p1",
            name: "propose_actions",
            input: {
              actions: [
                { type: "send_mpesa_payment_request", subscriptionId: subscription!.id, reason: "Renewal is due" },
                { type: "retry_stripe_invoice", paymentId: "00000000-0000-4000-8000-000000000000", reason: "Made up" },
              ],
            },
          },
        ],
      }),
      (request) => {
        const content = (request.turns.at(-1) as { results: { content: string }[] }).results[0]!.content;
        expect(JSON.parse(content)).toMatchObject({ proposed: 1, rejected: [expect.stringContaining("Stripe is not configured")] });
        return { text: "I prepared one payment prompt for your approval.", toolCalls: [] };
      },
    );
    const response = await app.inject({
      method: "POST",
      url: "/api/chat",
      headers: auth,
      payload: { message: "Collect overdue M-Pesa renewals", session_id: "session-actions-1" },
    });
    const approval = sseEvents(response.body).find((event) => event.type === "approval_required") as {
      context: { recommendations: { title: string; requires_approval: boolean }[] };
    };
    expect(approval.context.recommendations).toHaveLength(1);
    expect(approval.context.recommendations[0]!.title).toMatch(/^Send M-Pesa payment prompt/);
    expect(await db.select().from(mpesaRequests)).toHaveLength(0);

    const approve = () =>
      app.inject({ method: "POST", url: "/api/approve/session-actions-1", headers: auth, payload: { approved: true } });
    const first = await approve();
    expect(first.json()).toMatchObject({ status: "executed", results: [{ ok: true }] });
    expect((await approve()).statusCode).toBe(404);
    expect(await db.select().from(mpesaRequests)).toHaveLength(1);

    const listed = (await get("/api/approvals")).json();
    expect(listed[0]).toMatchObject({ sessionId: "session-actions-1", status: "executed", question: "Collect overdue M-Pesa renewals" });
    expect(listed[0].actions[0].title).toMatch(/^Send M-Pesa payment prompt/);
    expect((await get("/api/approvals?status=pending")).json()).toEqual([]);

    const [stored] = await db.select().from(approvals).where(eq(approvals.sessionId, "session-actions-1"));
    expect(stored!.status).toBe("executed");
    const messages = await db.select().from(chatMessages).where(eq(chatMessages.sessionId, "session-actions-1"));
    expect(messages.at(-1)!.content).toMatch(/^Approved actions:/);
  });

  it("refuses to chat when no model is configured", async () => {
    const bare = await buildApp({ env: testEnv(), db });
    const response = await bare.inject({
      method: "POST",
      url: "/api/chat",
      headers: auth,
      payload: { message: "hi", session_id: "session-nomodel" },
    });
    expect(response.statusCode).toBe(503);
    await bare.close();
  });
});

import { randomBytes } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpProblem, type AppDeps } from "../app.js";
import { mpesaRequests, plans, subscriptions } from "../db/schema.js";
import { resolveCustomer } from "../ledger/customers.js";
import { findPlan } from "../ledger/plans.js";
import { normalizeKenyanPhone } from "../providers/mpesa/format.js";

const limited = { rateLimit: { max: 10, timeWindow: "1 minute" } };
const name = z.string().trim().min(2).max(120);
const email = z.string().trim().email().max(254);

export function mpesaReference(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  return `KP${Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("")}`;
}

export const checkoutRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  const activePlan = async (planId: string) => {
    const plan = await findPlan(deps.db, planId);
    if (!plan || !plan.active) throw new HttpProblem(404, "Unknown plan");
    return plan;
  };

  app.get("/api/public/plans", async () => {
    const rows = await deps.db.select().from(plans).where(eq(plans.active, true)).orderBy(asc(plans.amountMinor));
    return {
      providers: { stripe: Boolean(deps.stripe), paypal: Boolean(deps.paypal), mpesa: Boolean(deps.mpesa) },
      keys: {
        stripePublishableKey: deps.stripe?.publishableKey ?? null,
        paypalClientId: deps.paypal?.clientId ?? null,
      },
      plans: rows.map((plan) => ({
        id: plan.id,
        name: plan.name,
        tier: plan.tier,
        amountMinor: plan.amountMinor,
        currency: plan.currency,
        interval: plan.interval,
        intervalCount: plan.intervalCount,
        paypalPlanId: plan.paypalPlanId,
        methods: [
          ...(deps.stripe && plan.stripePriceId ? ["card"] : []),
          ...(deps.paypal ? ["paypal"] : []),
          ...(deps.mpesa && plan.currency === "KES" ? ["mpesa"] : []),
        ],
      })),
    };
  });

  app.post(
    "/api/public/checkout/stripe",
    {
      config: limited,
      schema: { body: z.object({ planId: z.string(), name, email, idempotencyKey: z.string().uuid() }) },
    },
    async (request) => {
      if (!deps.stripe) throw new HttpProblem(503, "Card payments are not available");
      const plan = await activePlan(request.body.planId);
      const customerId = await resolveCustomer(deps.db, {
        provider: "stripe",
        name: request.body.name,
        email: request.body.email,
      });
      const stripeCustomerId = await deps.stripe.findOrCreateCustomer({
        email: request.body.email,
        name: request.body.name,
        customerId,
      });
      await resolveCustomer(deps.db, { provider: "stripe", externalId: stripeCustomerId, email: request.body.email });
      return deps.stripe.startSubscription({
        stripeCustomerId,
        plan,
        idempotencyKey: `checkout-${request.body.idempotencyKey}`,
      });
    },
  );

  app.post(
    "/api/public/checkout/paypal/orders",
    {
      config: limited,
      schema: { body: z.object({ planId: z.string(), name, email, idempotencyKey: z.string().uuid() }) },
    },
    async (request) => {
      if (!deps.paypal) throw new HttpProblem(503, "PayPal is not available");
      const plan = await activePlan(request.body.planId);
      const customerId = await resolveCustomer(deps.db, {
        provider: "paypal",
        name: request.body.name,
        email: request.body.email,
      });
      const order = await deps.paypal.service.createOrder({
        amountMinor: plan.amountMinor,
        currency: plan.currency,
        customerId,
        description: `${plan.name} (one ${plan.interval})`,
        requestId: `order-${request.body.idempotencyKey}`,
      });
      return { orderId: order.id };
    },
  );

  app.post(
    "/api/public/checkout/paypal/orders/:orderId/capture",
    { config: limited, schema: { params: z.object({ orderId: z.string().regex(/^[A-Z0-9]{8,32}$/) }) } },
    async (request) => {
      if (!deps.paypal) throw new HttpProblem(503, "PayPal is not available");
      const order = await deps.paypal.service.captureOrder(request.params.orderId);
      const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
      return { status: order.status, captureStatus: capture?.status ?? null };
    },
  );

  app.post(
    "/api/public/checkout/mpesa",
    {
      config: limited,
      schema: { body: z.object({ planId: z.string(), name, phone: z.string().min(9).max(16) }) },
    },
    async (request) => {
      if (!deps.mpesa) throw new HttpProblem(503, "M-Pesa is not available");
      const plan = await activePlan(request.body.planId);
      if (plan.currency !== "KES") throw new HttpProblem(400, "M-Pesa checkout needs a KES plan");
      const phone = normalizeKenyanPhone(request.body.phone);
      const customerId = await resolveCustomer(deps.db, { provider: "mpesa", name: request.body.name, phone });

      const [existing] = await deps.db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.customerId, customerId),
            eq(subscriptions.provider, "mpesa"),
            eq(subscriptions.planId, plan.id),
          ),
        )
        .limit(1);
      if (existing && ["active", "past_due"].includes(existing.status) && existing.currentPeriodEnd && existing.currentPeriodEnd > new Date()) {
        throw new HttpProblem(409, "This phone number already has an active subscription to that plan");
      }
      const subscription =
        existing ??
        (
          await deps.db
            .insert(subscriptions)
            .values({
              customerId,
              planId: plan.id,
              provider: "mpesa",
              externalId: mpesaReference(),
              status: "incomplete",
              tier: plan.tier,
              amountMinor: plan.amountMinor,
              currency: plan.currency,
              interval: plan.interval,
              intervalCount: plan.intervalCount,
              startedAt: new Date(),
              providerUpdatedAt: new Date(),
            })
            .returning()
        )[0]!;

      const { request: stk, customerMessage } = await deps.mpesa.requestPayment({
        customerId,
        subscriptionId: subscription.id,
        phone,
        amountMinor: plan.amountMinor,
        reference: subscription.externalId!,
        description: plan.name,
        purpose: "checkout",
      });
      return { checkoutRequestId: stk.checkoutRequestId, reference: subscription.externalId, message: customerMessage };
    },
  );

  app.get(
    "/api/public/checkout/mpesa/:checkoutRequestId",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: { params: z.object({ checkoutRequestId: z.string().min(8).max(64) }) },
    },
    async (request) => {
      const [row] = await deps.db
        .select({ status: mpesaRequests.status, resultDesc: mpesaRequests.resultDesc })
        .from(mpesaRequests)
        .where(eq(mpesaRequests.checkoutRequestId, request.params.checkoutRequestId))
        .limit(1);
      if (!row) throw new HttpProblem(404, "Unknown payment request");
      return { status: row.status, message: row.status === "pending" ? "Waiting for M-Pesa PIN" : row.resultDesc };
    },
  );
};

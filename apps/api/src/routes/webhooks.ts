import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type Stripe from "stripe";
import { z } from "zod";
import type { AppDeps } from "../app.js";
import { processOnce, type InboxResult } from "../ledger/inbox.js";
import { recordC2bPayment, settleB2cResult, type B2cResult, type C2bConfirmation } from "../providers/mpesa/billing.js";
import { handlePaypalEvent, type PaypalEvent } from "../providers/paypal/events.js";
import { readPaypalHeaders, verifyPaypalSignature } from "../providers/paypal/signature.js";
import { handleStripeEvent } from "../providers/stripe/events.js";

const ACCEPTED = { ResultCode: 0, ResultDesc: "Accepted" };

function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const webhookRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  const reporting = () => deps.currency!.reporting;
  const respond = (result: InboxResult) => (result === "failed" ? 500 : 200);

  app.post("/webhooks/stripe", async (request, reply) => {
    const stripe = deps.stripe;
    if (!stripe) return reply.code(404).send({ error: "Stripe is not configured" });
    let event: Stripe.Event;
    try {
      event = stripe.verifyWebhook(request.rawBody ?? Buffer.alloc(0), request.headers["stripe-signature"] as string | undefined);
    } catch {
      return reply.code(400).send({ error: "Invalid signature" });
    }
    const { result, error } = await processOnce(
      deps.db,
      { provider: "stripe", eventId: event.id, type: event.type, payload: event },
      (tx) => handleStripeEvent(tx, event, { reportingCurrency: reporting(), lookupCustomer: stripe.lookupCustomer }),
    );
    if (error) request.log.error({ err: error, eventId: event.id, type: event.type }, "Stripe webhook failed");
    return reply.code(respond(result)).send({ received: true, result });
  });

  app.post("/webhooks/paypal", async (request, reply) => {
    const paypal = deps.paypal;
    if (!paypal) return reply.code(404).send({ error: "PayPal is not configured" });
    try {
      await verifyPaypalSignature({
        headers: readPaypalHeaders(request.headers),
        rawBody: request.rawBody ?? Buffer.alloc(0),
        webhookId: paypal.webhookId,
        fetchCertificate: paypal.fetchCertificate,
      });
    } catch (error) {
      request.log.warn({ err: error }, "Rejected PayPal webhook");
      return reply.code(400).send({ error: "Invalid signature" });
    }
    const event = request.body as PaypalEvent;
    if (!event?.id || !event.event_type || !event.resource) return reply.code(400).send({ error: "Malformed event" });
    const { result, error } = await processOnce(
      deps.db,
      { provider: "paypal", eventId: event.id, type: event.event_type, payload: event },
      (tx) => handlePaypalEvent(tx, event, { reportingCurrency: reporting(), getPlan: (id) => paypal.service.getPlan(id) }),
    );
    if (error) request.log.error({ err: error, eventId: event.id, type: event.event_type }, "PayPal webhook failed");
    return reply.code(respond(result)).send({ received: true, result });
  });

  await app.register(async (mpesa) => {
    mpesa.addHook("onRequest", async (request, reply) => {
      const token = (request.params as { token?: string }).token ?? "";
      const callbacks = deps.mpesa?.callbacks;
      if (!callbacks || !sameSecret(token, callbacks.token)) {
        return reply.code(404).send({ error: "Not found" });
      }
      if (callbacks.allowedIps.length && !callbacks.allowedIps.includes(request.ip)) {
        request.log.warn({ ip: request.ip }, "M-Pesa callback from an address outside MPESA_ALLOWED_IPS");
        return reply.code(403).send({ error: "Forbidden" });
      }
    });

    const params = { schema: { params: z.object({ token: z.string() }) } };

    mpesa.post("/webhooks/mpesa/:token/stk", params, async (request) => {
      try {
        const result = await deps.mpesa!.handleStkCallback(request.body);
        request.log.info({ result }, "STK callback handled");
      } catch (error) {
        request.log.error({ err: error }, "Could not handle STK callback; the reconciler will query it");
      }
      return ACCEPTED;
    });

    mpesa.post("/webhooks/mpesa/:token/c2b/validation", params, async () => ({ ResultCode: "0", ResultDesc: "Accepted" }));

    mpesa.post("/webhooks/mpesa/:token/c2b/confirmation", params, async (request) => {
      const confirmation = request.body as C2bConfirmation;
      if (!confirmation?.TransID) {
        request.log.warn("C2B confirmation without TransID");
        return ACCEPTED;
      }
      const { error } = await processOnce(
        deps.db,
        { provider: "mpesa", eventId: `c2b:${confirmation.TransID}`, type: "c2b_confirmation", payload: confirmation },
        async (tx) => {
          await recordC2bPayment(tx, confirmation, reporting());
          return "processed";
        },
      );
      if (error) request.log.error({ err: error, transId: confirmation.TransID }, "C2B confirmation failed; stored for replay");
      return { ResultCode: 0, ResultDesc: "Success" };
    });

    mpesa.post("/webhooks/mpesa/:token/b2c/result", params, async (request) => {
      const result = (request.body as { Result?: B2cResult })?.Result;
      if (!result?.OriginatorConversationID) return ACCEPTED;
      const { error } = await processOnce(
        deps.db,
        { provider: "mpesa", eventId: `b2c:${result.OriginatorConversationID}`, type: "b2c_result", payload: request.body },
        async (tx) => ((await settleB2cResult(tx, result)) ? "processed" : "ignored"),
      );
      if (error) request.log.error({ err: error }, "B2C result failed");
      return ACCEPTED;
    });

    mpesa.post("/webhooks/mpesa/:token/b2c/timeout", params, async (request) => {
      request.log.warn({ body: request.body }, "B2C request timed out in the M-Pesa queue");
      return ACCEPTED;
    });
  });
};

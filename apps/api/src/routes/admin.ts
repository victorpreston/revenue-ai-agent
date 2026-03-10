import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpProblem, type AppDeps } from "../app.js";
import { auditLog, payments, plans } from "../db/schema.js";
import { wholeShillings } from "../providers/mpesa/format.js";

const MPESA_B2C_PATHS = (token: string) => ({
  resultPath: `/webhooks/mpesa/${token}/b2c/result`,
  timeoutPath: `/webhooks/mpesa/${token}/b2c/timeout`,
});

export const adminRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  app.get("/api/admin/plans", () => deps.db.select().from(plans).orderBy(asc(plans.amountMinor)));

  app.post(
    "/api/admin/mpesa/refunds",
    { schema: { body: z.object({ paymentId: z.string().uuid(), reason: z.string().min(1).max(100) }) } },
    async (request) => {
      const gateway = deps.mpesa;
      if (!gateway) throw new HttpProblem(503, "M-Pesa is not configured");
      const [payment] = await deps.db
        .select()
        .from(payments)
        .where(and(eq(payments.id, request.body.paymentId), eq(payments.provider, "mpesa"), eq(payments.kind, "charge")))
        .limit(1);
      if (!payment || payment.status !== "succeeded") throw new HttpProblem(404, "No successful M-Pesa payment with that id");
      const phone = typeof payment.metadata.phone === "string" ? payment.metadata.phone : null;
      if (!phone) throw new HttpProblem(422, "The payment has no phone number to refund to");
      const [existing] = await deps.db
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.provider, "mpesa"),
            eq(payments.kind, "refund"),
            inArray(payments.status, ["pending", "succeeded"]),
            sql`${payments.metadata}->>'refundOf' = ${payment.id}`,
          ),
        )
        .limit(1);
      if (existing) throw new HttpProblem(409, "A refund for this payment is already pending or complete");

      const response = await gateway.client.b2cPayment({
        phone,
        amount: wholeShillings(payment.amountMinor),
        remarks: request.body.reason,
        occasion: `Refund ${payment.externalId}`,
        ...MPESA_B2C_PATHS(gateway.callbacks.token),
      });
      await deps.db.insert(payments).values({
        provider: "mpesa",
        externalId: `b2c:${response.OriginatorConversationID}`,
        kind: "refund",
        customerId: payment.customerId,
        subscriptionId: payment.subscriptionId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        amountReportingMinor: payment.amountReportingMinor,
        status: "pending",
        method: "mpesa",
        occurredAt: new Date(),
        metadata: { refundOf: payment.id, conversationId: response.ConversationID },
      });
      await deps.db.insert(auditLog).values({
        actor: "admin",
        action: "mpesa.refund_requested",
        subject: payment.id,
        details: { reason: request.body.reason, originatorConversationId: response.OriginatorConversationID },
      });
      return { status: "pending", originatorConversationId: response.OriginatorConversationID };
    },
  );
};

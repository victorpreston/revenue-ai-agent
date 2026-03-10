import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { approvals, auditLog, chatMessages, customers, payments, subscriptions } from "../db/schema.js";
import type { MpesaGateway } from "../providers/mpesa/gateway.js";
import type { StripeService } from "../providers/stripe/service.js";

export const actionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("retry_stripe_invoice"),
    paymentId: z.string().uuid().describe("RevAgent payment id of a failed Stripe invoice payment"),
    reason: z.string().min(1).max(300),
  }),
  z.object({
    type: z.literal("send_mpesa_payment_request"),
    subscriptionId: z.string().uuid().describe("RevAgent id of an M-Pesa subscription that is due or past due"),
    reason: z.string().min(1).max(300),
  }),
]);

export type Action = z.infer<typeof actionSchema>;

export interface ValidatedAction {
  action: Action;
  title: string;
  description: string;
  estimatedImpact: string;
  category: string;
}

export interface ActionServices {
  stripe?: StripeService;
  mpesa?: MpesaGateway;
}

export class ActionValidationError extends Error {}

export async function validateAction(
  db: Db,
  action: Action,
  services: ActionServices,
  formatMoney: (minor: number, currency: string) => string,
): Promise<ValidatedAction> {
  if (action.type === "retry_stripe_invoice") {
    if (!services.stripe) throw new ActionValidationError("Stripe is not configured");
    const [payment] = await db
      .select({ payment: payments, customer: customers })
      .from(payments)
      .leftJoin(customers, eq(customers.id, payments.customerId))
      .where(eq(payments.id, action.paymentId))
      .limit(1);
    if (!payment) throw new ActionValidationError(`Payment ${action.paymentId} does not exist`);
    if (payment.payment.provider !== "stripe" || !payment.payment.externalId.startsWith("in_")) {
      throw new ActionValidationError("Only failed Stripe invoice payments can be retried");
    }
    if (payment.payment.status !== "failed") throw new ActionValidationError("That invoice is not in a failed state");
    const amount = formatMoney(payment.payment.amountMinor, payment.payment.currency);
    return {
      action,
      title: `Retry Stripe invoice for ${payment.customer?.name ?? "customer"}`,
      description: `Charge the saved card again for invoice ${payment.payment.externalId}. ${action.reason}`,
      estimatedImpact: `Recover ${amount}`,
      category: "billing",
    };
  }

  if (!services.mpesa) throw new ActionValidationError("M-Pesa is not configured");
  const [row] = await db
    .select({ subscription: subscriptions, customer: customers })
    .from(subscriptions)
    .innerJoin(customers, eq(customers.id, subscriptions.customerId))
    .where(eq(subscriptions.id, action.subscriptionId))
    .limit(1);
  if (!row) throw new ActionValidationError(`Subscription ${action.subscriptionId} does not exist`);
  if (row.subscription.provider !== "mpesa") throw new ActionValidationError("Only M-Pesa subscriptions can get an STK request");
  if (!["active", "past_due"].includes(row.subscription.status)) {
    throw new ActionValidationError(`Subscription is ${row.subscription.status}`);
  }
  if (!row.customer.phone) throw new ActionValidationError("Customer has no phone number on file");
  const amount = formatMoney(row.subscription.amountMinor, row.subscription.currency);
  return {
    action,
    title: `Send M-Pesa payment prompt to ${row.customer.name}`,
    description: `Send an STK push for ${amount} to ${maskPhone(row.customer.phone)} to renew the ${row.subscription.tier} plan. ${action.reason}`,
    estimatedImpact: `Collect ${amount}`,
    category: "collections",
  };
}

export function maskPhone(phone: string): string {
  return phone.length > 6 ? `${phone.slice(0, 6)}***${phone.slice(-3)}` : phone;
}

async function executeAction(
  db: Db,
  action: Action,
  services: ActionServices,
  idempotencyKey: string,
): Promise<{ ok: boolean; message: string }> {
  if (action.type === "retry_stripe_invoice") {
    const [payment] = await db.select().from(payments).where(eq(payments.id, action.paymentId)).limit(1);
    if (!payment || payment.status !== "failed") return { ok: false, message: "Invoice is no longer in a failed state" };
    const result = await services.stripe!.retryInvoice(payment.externalId, idempotencyKey);
    return {
      ok: result.paid,
      message: result.paid
        ? `Invoice ${payment.externalId} was paid`
        : `Stripe attempted the charge; invoice status is ${result.status}`,
    };
  }
  const [row] = await db
    .select({ subscription: subscriptions, customer: customers })
    .from(subscriptions)
    .innerJoin(customers, eq(customers.id, subscriptions.customerId))
    .where(eq(subscriptions.id, action.subscriptionId))
    .limit(1);
  if (!row?.customer.phone) return { ok: false, message: "Subscription or phone number not found" };
  const { request } = await services.mpesa!.requestPayment({
    customerId: row.customer.id,
    subscriptionId: row.subscription.id,
    phone: row.customer.phone,
    amountMinor: row.subscription.amountMinor,
    reference: row.subscription.externalId ?? "RevAgent",
    description: "Subscription",
    purpose: "collection",
  });
  return { ok: true, message: `STK push sent (${request.checkoutRequestId}); waiting for the customer to enter their PIN` };
}

export async function decideApproval(
  db: Db,
  input: { sessionId: string; approved: boolean; rejectionReason?: string | null; actor: string },
  services: ActionServices,
): Promise<{ status: "executed" | "failed" | "rejected"; results: { ok: boolean; message: string }[] } | null> {
  const [pending] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.sessionId, input.sessionId), eq(approvals.status, "pending")))
    .orderBy(desc(approvals.createdAt))
    .limit(1);
  if (!pending) return null;

  if (!input.approved) {
    const [claimed] = await db
      .update(approvals)
      .set({ status: "rejected", rejectionReason: input.rejectionReason ?? null, decidedAt: new Date() })
      .where(and(eq(approvals.id, pending.id), eq(approvals.status, "pending")))
      .returning({ id: approvals.id });
    if (!claimed) return null;
    await db.insert(auditLog).values({
      actor: input.actor,
      action: "approval.rejected",
      subject: pending.id,
      details: { reason: input.rejectionReason ?? null },
    });
    await db.insert(chatMessages).values({
      sessionId: input.sessionId,
      role: "assistant",
      content: `Recommendations rejected${input.rejectionReason ? `: ${input.rejectionReason}` : "."} Nothing was executed.`,
    });
    return { status: "rejected", results: [] };
  }

  const [claimed] = await db
    .update(approvals)
    .set({ status: "executed", decidedAt: new Date() })
    .where(and(eq(approvals.id, pending.id), eq(approvals.status, "pending")))
    .returning({ id: approvals.id });
  if (!claimed) return null;

  const actions = (pending.actions as ValidatedAction[]).map((item) => item.action);
  const results: { ok: boolean; message: string }[] = [];
  for (const [index, action] of actions.entries()) {
    try {
      results.push(await executeAction(db, action, services, `approval-${pending.id}-${index}`));
    } catch (error) {
      results.push({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  }
  const status = results.every((result) => result.ok) ? "executed" : "failed";
  await db.update(approvals).set({ status, result: results }).where(eq(approvals.id, pending.id));
  await db.insert(auditLog).values({
    actor: input.actor,
    action: `approval.${status}`,
    subject: pending.id,
    details: { actions, results },
  });
  await db.insert(chatMessages).values({
    sessionId: input.sessionId,
    role: "assistant",
    content: ["Approved actions:", ...results.map((result) => `- ${result.ok ? "Done" : "Failed"}: ${result.message}`)].join("\n"),
  });
  return { status, results };
}

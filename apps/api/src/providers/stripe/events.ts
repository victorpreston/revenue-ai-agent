import { and, eq, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Tx } from "../../db/client.js";
import { payments, subscriptions } from "../../db/schema.js";
import { resolveCustomer } from "../../ledger/customers.js";
import type { HandlerOutcome } from "../../ledger/inbox.js";
import { recordPayment, type PaymentStatus } from "../../ledger/payments.js";
import { findPlanByStripePrice } from "../../ledger/plans.js";
import {
  applySubscriptionState,
  type BillingInterval,
  type SubscriptionStatus,
} from "../../ledger/subscriptions.js";
import { monthlyAmountMinor } from "../../lib/money.js";

export const ONE_TIME_METADATA_KEY = "revagent_kind";

export interface StripeContactLookup {
  (customerId: string): Promise<{ name?: string | null; email?: string | null; phone?: string | null } | null>;
}

export interface StripeEventContext {
  reportingCurrency: string;
  lookupCustomer?: StripeContactLookup;
}

const SUBSCRIPTION_STATUS: Record<Stripe.Subscription.Status, SubscriptionStatus> = {
  incomplete: "incomplete",
  incomplete_expired: "canceled",
  trialing: "trialing",
  active: "active",
  past_due: "past_due",
  unpaid: "paused",
  paused: "paused",
  canceled: "canceled",
};

const fromUnix = (seconds: number) => new Date(seconds * 1000);

const INTERVALS: readonly BillingInterval[] = ["day", "week", "month", "year"];

function billingInterval(value: string): BillingInterval {
  if ((INTERVALS as readonly string[]).includes(value)) return value as BillingInterval;
  throw new Error(`Unsupported Stripe billing interval ${value}`);
}
const idOf = (value: string | { id: string } | null | undefined) =>
  value == null ? null : typeof value === "string" ? value : value.id;

export async function handleStripeEvent(tx: Tx, event: Stripe.Event, ctx: StripeEventContext): Promise<HandlerOutcome> {
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      await syncSubscription(tx, event.data.object, fromUnix(event.created), ctx);
      return "processed";
    case "invoice.paid":
    case "invoice.payment_failed":
      return recordInvoice(tx, event.data.object, event.type === "invoice.paid" ? "succeeded" : "failed", ctx);
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
      return recordOneTimePayment(tx, event.data.object, event.type, fromUnix(event.created), ctx);
    case "refund.created":
    case "refund.updated":
    case "refund.failed":
      await recordRefund(tx, event.data.object, ctx);
      return "processed";
    case "charge.dispute.created":
    case "charge.dispute.closed":
      await recordDispute(tx, event.data.object, ctx);
      return "processed";
    default:
      return "ignored";
  }
}

async function customerFor(tx: Tx, stripeCustomerId: string | null, ctx: StripeEventContext, hint?: { name?: string | null; email?: string | null }) {
  if (!stripeCustomerId) return null;
  const contact = hint?.email ? hint : ((await ctx.lookupCustomer?.(stripeCustomerId)) ?? hint ?? {});
  return resolveCustomer(tx, { provider: "stripe", externalId: stripeCustomerId, ...contact });
}

export function subscriptionAmount(subscription: Stripe.Subscription): {
  amountMinor: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  priceId: string | null;
} {
  const items = subscription.items.data;
  const recurring = items.filter((item) => item.price.recurring && item.price.unit_amount != null);
  const first = recurring[0];
  if (!first) {
    return { amountMinor: 0, currency: subscription.currency, interval: "month", intervalCount: 1, priceId: null };
  }
  const sameCadence = recurring.every(
    (item) =>
      item.price.recurring!.interval === first.price.recurring!.interval &&
      item.price.recurring!.interval_count === first.price.recurring!.interval_count,
  );
  const lineAmount = (item: Stripe.SubscriptionItem) => (item.price.unit_amount ?? 0) * (item.quantity ?? 1);
  if (sameCadence) {
    return {
      amountMinor: recurring.reduce((sum, item) => sum + lineAmount(item), 0),
      currency: subscription.currency,
      interval: billingInterval(first.price.recurring!.interval),
      intervalCount: first.price.recurring!.interval_count,
      priceId: first.price.id,
    };
  }
  return {
    amountMinor: recurring.reduce(
      (sum, item) =>
        sum + monthlyAmountMinor(
            lineAmount(item),
            billingInterval(item.price.recurring!.interval),
            item.price.recurring!.interval_count,
          ),
      0,
    ),
    currency: subscription.currency,
    interval: "month",
    intervalCount: 1,
    priceId: first.price.id,
  };
}

async function syncSubscription(tx: Tx, subscription: Stripe.Subscription, observedAt: Date, ctx: StripeEventContext) {
  const customerId = await customerFor(tx, idOf(subscription.customer), ctx);
  if (!customerId) throw new Error(`Subscription ${subscription.id} has no customer`);
  const amount = subscriptionAmount(subscription);
  const plan = amount.priceId ? await findPlanByStripePrice(tx, amount.priceId) : undefined;
  const firstItem = subscription.items.data[0];

  const update = await applySubscriptionState(
    tx,
    {
      provider: "stripe",
      externalId: subscription.id,
      customerId,
      planId: plan?.id ?? null,
      tier: plan?.tier ?? subscription.metadata?.tier ?? firstItem?.price.nickname ?? "Standard",
      status: SUBSCRIPTION_STATUS[subscription.status] ?? "incomplete",
      amountMinor: amount.amountMinor,
      currency: amount.currency,
      interval: amount.interval,
      intervalCount: amount.intervalCount,
      currentPeriodStart: firstItem ? fromUnix(firstItem.current_period_start) : null,
      currentPeriodEnd: firstItem ? fromUnix(firstItem.current_period_end) : null,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      startedAt: fromUnix(subscription.start_date),
      canceledAt: subscription.ended_at ? fromUnix(subscription.ended_at) : null,
      observedAt,
    },
    ctx.reportingCurrency,
  );

  if (!update.stale) {
    await tx
      .update(payments)
      .set({ subscriptionId: update.subscriptionId })
      .where(
        and(
          eq(payments.provider, "stripe"),
          isNull(payments.subscriptionId),
          sql`${payments.metadata}->>'stripeSubscriptionId' = ${subscription.id}`,
        ),
      );
  }
}

async function recordInvoice(
  tx: Tx,
  invoice: Stripe.Invoice,
  status: PaymentStatus,
  ctx: StripeEventContext,
): Promise<HandlerOutcome> {
  const amountMinor = status === "succeeded" ? invoice.amount_paid : invoice.amount_due;
  if (!invoice.id || amountMinor <= 0) return "ignored";

  const customerId = await customerFor(tx, idOf(invoice.customer), ctx, {
    name: invoice.customer_name,
    email: invoice.customer_email,
  });
  const stripeSubscriptionId = idOf(invoice.parent?.subscription_details?.subscription);
  const subscriptionId = stripeSubscriptionId ? await localSubscriptionId(tx, stripeSubscriptionId) : null;
  const paidAt = invoice.status_transitions?.paid_at;

  await recordPayment(
    tx,
    {
      provider: "stripe",
      externalId: invoice.id,
      customerId,
      subscriptionId,
      amountMinor,
      currency: invoice.currency,
      status,
      method: "card",
      failureCode: status === "failed" ? "invoice_payment_failed" : null,
      failureMessage: status === "failed" ? `Payment attempt ${invoice.attempt_count} failed` : null,
      occurredAt: fromUnix(paidAt ?? invoice.created),
      metadata: {
        billingReason: invoice.billing_reason,
        attemptCount: invoice.attempt_count,
        nextPaymentAttempt: invoice.next_payment_attempt,
        ...(stripeSubscriptionId ? { stripeSubscriptionId } : {}),
      },
    },
    ctx.reportingCurrency,
  );
  return "processed";
}

async function localSubscriptionId(tx: Tx, stripeSubscriptionId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(and(eq(subscriptions.provider, "stripe"), eq(subscriptions.externalId, stripeSubscriptionId)))
    .limit(1);
  return row?.id ?? null;
}

async function recordOneTimePayment(
  tx: Tx,
  intent: Stripe.PaymentIntent,
  type: string,
  occurredAt: Date,
  ctx: StripeEventContext,
): Promise<HandlerOutcome> {
  if (intent.metadata?.[ONE_TIME_METADATA_KEY] !== "one_time") return "ignored";
  const status: PaymentStatus =
    type === "payment_intent.succeeded" ? "succeeded" : type === "payment_intent.canceled" ? "canceled" : "failed";
  const customerId =
    intent.metadata.revagent_customer_id ?? (await customerFor(tx, idOf(intent.customer), ctx, { email: intent.receipt_email }));

  await recordPayment(
    tx,
    {
      provider: "stripe",
      externalId: intent.id,
      customerId,
      amountMinor: status === "succeeded" ? intent.amount_received : intent.amount,
      currency: intent.currency,
      status,
      method: "card",
      failureCode: intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? null,
      failureMessage: intent.last_payment_error?.message ?? null,
      occurredAt,
      metadata: { description: intent.description },
    },
    ctx.reportingCurrency,
  );
  return "processed";
}

const REFUND_STATUS: Record<string, PaymentStatus> = {
  pending: "pending",
  requires_action: "pending",
  succeeded: "succeeded",
  failed: "failed",
  canceled: "canceled",
};

async function chargeOwner(tx: Tx, paymentIntentId: string | null) {
  if (!paymentIntentId) return null;
  const [row] = await tx
    .select({ customerId: payments.customerId, subscriptionId: payments.subscriptionId })
    .from(payments)
    .where(and(eq(payments.provider, "stripe"), eq(payments.externalId, paymentIntentId), eq(payments.kind, "charge")))
    .limit(1);
  return row ?? null;
}

async function recordRefund(tx: Tx, refund: Stripe.Refund, ctx: StripeEventContext) {
  const owner = await chargeOwner(tx, idOf(refund.payment_intent));
  await recordPayment(
    tx,
    {
      provider: "stripe",
      externalId: refund.id,
      kind: "refund",
      customerId: owner?.customerId ?? null,
      subscriptionId: owner?.subscriptionId ?? null,
      amountMinor: refund.amount,
      currency: refund.currency,
      status: REFUND_STATUS[refund.status ?? "pending"] ?? "pending",
      method: "card",
      failureCode: refund.failure_reason ?? null,
      occurredAt: fromUnix(refund.created),
      metadata: { reason: refund.reason, charge: idOf(refund.charge) },
    },
    ctx.reportingCurrency,
  );
}

async function recordDispute(tx: Tx, dispute: Stripe.Dispute, ctx: StripeEventContext) {
  const owner = await chargeOwner(tx, idOf(dispute.payment_intent));
  const status: PaymentStatus = dispute.status === "lost" ? "succeeded" : dispute.status === "won" ? "canceled" : "pending";
  await recordPayment(
    tx,
    {
      provider: "stripe",
      externalId: dispute.id,
      kind: "dispute",
      customerId: owner?.customerId ?? null,
      subscriptionId: owner?.subscriptionId ?? null,
      amountMinor: dispute.amount,
      currency: dispute.currency,
      status,
      method: "card",
      failureCode: dispute.reason,
      occurredAt: fromUnix(dispute.created),
      metadata: { disputeStatus: dispute.status },
    },
    ctx.reportingCurrency,
  );
}

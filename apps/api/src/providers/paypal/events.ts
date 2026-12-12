import { and, eq } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { customers, payments, subscriptions } from "../../db/schema.js";
import { resolveCustomer } from "../../ledger/customers.js";
import type { HandlerOutcome } from "../../ledger/inbox.js";
import { recordPayment, type PaymentStatus } from "../../ledger/payments.js";
import { findPlanByPaypalPlan } from "../../ledger/plans.js";
import { applySubscriptionState, type BillingInterval, type SubscriptionStatus } from "../../ledger/subscriptions.js";
import { toMinor } from "../../lib/money.js";
import type { PaypalMoney, PaypalPlanDetails } from "./service.js";

export interface PaypalEvent {
  id: string;
  event_type: string;
  create_time: string;
  resource: Record<string, unknown>;
}

export interface PaypalEventContext {
  reportingCurrency: string;
  getPlan?: (planId: string) => Promise<PaypalPlanDetails>;
}

interface PaypalSubscription {
  id: string;
  status: string;
  plan_id: string;
  quantity?: string;
  start_time?: string;
  create_time?: string;
  update_time?: string;
  status_update_time?: string;
  subscriber?: { email_address?: string; payer_id?: string; name?: { given_name?: string; surname?: string } };
  billing_info?: {
    next_billing_time?: string;
    last_payment?: { amount?: PaypalMoney; time?: string };
    failed_payments_count?: number;
  };
}

const SUBSCRIPTION_STATUS: Record<string, SubscriptionStatus> = {
  APPROVAL_PENDING: "incomplete",
  APPROVED: "incomplete",
  ACTIVE: "active",
  SUSPENDED: "paused",
  CANCELLED: "canceled",
  EXPIRED: "canceled",
};

const CAPTURE_STATUS: Record<string, PaymentStatus> = {
  COMPLETED: "succeeded",
  PENDING: "pending",
  DECLINED: "failed",
  FAILED: "failed",
  DENIED: "failed",
};

const moneyMinor = (money: PaypalMoney | { total?: string; currency?: string } | undefined) => {
  if (!money) return null;
  const value = "value" in money ? money.value : money.total;
  const currency = "currency_code" in money ? money.currency_code : money.currency;
  if (value == null || !currency) return null;
  return { amountMinor: toMinor(value, currency), currency };
};

export async function handlePaypalEvent(tx: Tx, event: PaypalEvent, ctx: PaypalEventContext): Promise<HandlerOutcome> {
  const resource = event.resource;
  switch (event.event_type) {
    case "BILLING.SUBSCRIPTION.CREATED":
    case "BILLING.SUBSCRIPTION.ACTIVATED":
    case "BILLING.SUBSCRIPTION.UPDATED":
    case "BILLING.SUBSCRIPTION.RE-ACTIVATED":
    case "BILLING.SUBSCRIPTION.SUSPENDED":
    case "BILLING.SUBSCRIPTION.CANCELLED":
    case "BILLING.SUBSCRIPTION.EXPIRED":
    case "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
      await syncSubscription(tx, resource as unknown as PaypalSubscription, new Date(event.create_time), event.event_type, ctx);
      return "processed";
    case "PAYMENT.SALE.COMPLETED":
    case "PAYMENT.SALE.PENDING":
    case "PAYMENT.SALE.DENIED":
      await recordSale(tx, resource, event.event_type, ctx);
      return "processed";
    case "PAYMENT.CAPTURE.COMPLETED":
    case "PAYMENT.CAPTURE.PENDING":
    case "PAYMENT.CAPTURE.DECLINED":
    case "PAYMENT.CAPTURE.DENIED":
      await recordCapture(tx, resource, ctx);
      return "processed";
    case "PAYMENT.CAPTURE.REFUNDED":
    case "PAYMENT.SALE.REFUNDED":
    case "PAYMENT.CAPTURE.REVERSED":
    case "PAYMENT.SALE.REVERSED":
      await recordRefund(tx, resource, event.event_type, ctx);
      return "processed";
    default:
      return "ignored";
  }
}

async function planTerms(tx: Tx, planId: string, ctx: PaypalEventContext) {
  const plan = await findPlanByPaypalPlan(tx, planId);
  if (plan) {
    return {
      planId: plan.id,
      tier: plan.tier,
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      interval: plan.interval,
      intervalCount: plan.intervalCount,
    };
  }
  const details = await ctx.getPlan?.(planId);
  const cycle = details?.billing_cycles?.find((item) => item.tenure_type === "REGULAR");
  const price = moneyMinor(cycle?.pricing_scheme?.fixed_price);
  if (!cycle || !price) throw new Error(`Cannot price PayPal plan ${planId}; add it to the plans table`);
  return {
    planId: null,
    tier: details?.name ?? "Standard",
    amountMinor: price.amountMinor,
    currency: price.currency,
    interval: cycle.frequency.interval_unit.toLowerCase() as BillingInterval,
    intervalCount: cycle.frequency.interval_count,
  };
}

async function syncSubscription(
  tx: Tx,
  subscription: PaypalSubscription,
  eventTime: Date,
  eventType: string,
  ctx: PaypalEventContext,
) {
  const subscriber = subscription.subscriber;
  const name = [subscriber?.name?.given_name, subscriber?.name?.surname].filter(Boolean).join(" ");
  const customerId = await resolveCustomer(tx, {
    provider: "paypal",
    externalId: subscriber?.payer_id,
    name,
    email: subscriber?.email_address,
  });
  const terms = await planTerms(tx, subscription.plan_id, ctx);
  const quantity = Math.max(Number(subscription.quantity ?? 1) || 1, 1);

  let status = SUBSCRIPTION_STATUS[subscription.status] ?? "incomplete";
  const failedPayments = subscription.billing_info?.failed_payments_count ?? 0;
  if (status === "active" && (failedPayments > 0 || eventType === "BILLING.SUBSCRIPTION.PAYMENT.FAILED")) {
    status = "past_due";
  }

  const observed = subscription.status_update_time ?? subscription.update_time;
  await applySubscriptionState(
    tx,
    {
      provider: "paypal",
      externalId: subscription.id,
      customerId,
      planId: terms.planId,
      tier: terms.tier,
      status,
      amountMinor: terms.amountMinor * quantity,
      currency: terms.currency,
      interval: terms.interval,
      intervalCount: terms.intervalCount,
      currentPeriodStart: subscription.billing_info?.last_payment?.time
        ? new Date(subscription.billing_info.last_payment.time)
        : null,
      currentPeriodEnd: subscription.billing_info?.next_billing_time
        ? new Date(subscription.billing_info.next_billing_time)
        : null,
      startedAt: new Date(subscription.start_time ?? subscription.create_time ?? eventTime),
      canceledAt: status === "canceled" && observed ? new Date(observed) : null,
      observedAt: observed ? new Date(observed) : eventTime,
    },
    ctx.reportingCurrency,
  );
}

async function subscriptionOwner(tx: Tx, paypalSubscriptionId: unknown) {
  if (typeof paypalSubscriptionId !== "string") return null;
  const [row] = await tx
    .select({ subscriptionId: subscriptions.id, customerId: subscriptions.customerId })
    .from(subscriptions)
    .where(and(eq(subscriptions.provider, "paypal"), eq(subscriptions.externalId, paypalSubscriptionId)))
    .limit(1);
  return row ?? null;
}

async function recordSale(tx: Tx, sale: Record<string, unknown>, eventType: string, ctx: PaypalEventContext) {
  const amount = moneyMinor(sale.amount as { total?: string; currency?: string });
  if (!amount) throw new Error(`PayPal sale ${String(sale.id)} has no amount`);
  const owner = await subscriptionOwner(tx, sale.billing_agreement_id);
  const status: PaymentStatus =
    eventType === "PAYMENT.SALE.COMPLETED" ? "succeeded" : eventType === "PAYMENT.SALE.DENIED" ? "failed" : "pending";
  await recordPayment(
    tx,
    {
      provider: "paypal",
      externalId: String(sale.id),
      customerId: owner?.customerId ?? null,
      subscriptionId: owner?.subscriptionId ?? null,
      ...amount,
      status,
      method: "paypal",
      failureCode: status === "failed" ? "sale_denied" : null,
      occurredAt: new Date(String(sale.update_time ?? sale.create_time)),
      metadata: { billingAgreementId: sale.billing_agreement_id ?? null },
    },
    ctx.reportingCurrency,
  );
}

async function existingCustomer(tx: Tx, customerId: unknown): Promise<string | null> {
  if (typeof customerId !== "string" || !/^[0-9a-f-]{36}$/i.test(customerId)) return null;
  const [row] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId)).limit(1);
  return row?.id ?? null;
}

async function recordCapture(tx: Tx, capture: Record<string, unknown>, ctx: PaypalEventContext) {
  const amount = moneyMinor(capture.amount as PaypalMoney);
  if (!amount) throw new Error(`PayPal capture ${String(capture.id)} has no amount`);
  const status = CAPTURE_STATUS[String(capture.status)] ?? "pending";
  const statusDetails = capture.status_details as { reason?: string } | undefined;
  await recordPayment(
    tx,
    {
      provider: "paypal",
      externalId: String(capture.id),
      customerId: await existingCustomer(tx, capture.custom_id),
      ...amount,
      status,
      method: "paypal",
      failureCode: status === "failed" ? (statusDetails?.reason ?? "capture_declined") : null,
      occurredAt: new Date(String(capture.update_time ?? capture.create_time)),
    },
    ctx.reportingCurrency,
  );
}

async function recordRefund(tx: Tx, refund: Record<string, unknown>, eventType: string, ctx: PaypalEventContext) {
  const amount = moneyMinor((refund.amount as PaypalMoney | undefined) ?? (refund.total_refunded_amount as PaypalMoney | undefined));
  if (!amount) throw new Error(`PayPal refund ${String(refund.id)} has no amount`);
  const sourceId = typeof refund.sale_id === "string" ? refund.sale_id : linkedCaptureId(refund);
  let owner: { customerId: string | null; subscriptionId: string | null } | null = null;
  if (sourceId) {
    const [row] = await tx
      .select({ customerId: payments.customerId, subscriptionId: payments.subscriptionId })
      .from(payments)
      .where(and(eq(payments.provider, "paypal"), eq(payments.externalId, sourceId), eq(payments.kind, "charge")))
      .limit(1);
    owner = row ?? null;
  }
  const reversed = eventType.endsWith("REVERSED");
  await recordPayment(
    tx,
    {
      provider: "paypal",
      externalId: String(refund.id),
      kind: reversed ? "dispute" : "refund",
      customerId: owner?.customerId ?? null,
      subscriptionId: owner?.subscriptionId ?? null,
      ...amount,
      status: "succeeded",
      method: "paypal",
      failureCode: reversed ? "reversed" : null,
      occurredAt: new Date(String(refund.update_time ?? refund.create_time)),
      metadata: { source: sourceId },
    },
    ctx.reportingCurrency,
  );
}

function linkedCaptureId(refund: Record<string, unknown>): string | null {
  const links = refund.links as { rel?: string; href?: string }[] | undefined;
  const up = links?.find((link) => link.rel === "up")?.href;
  return up?.match(/\/captures\/([^/?]+)/)?.[1] ?? null;
}

import { and, eq, lt, sql } from "drizzle-orm";
import type { Db, DbOrTx, Tx } from "../../db/client.js";
import { mpesaRequests, payments, subscriptions } from "../../db/schema.js";
import { resolveCustomer } from "../../ledger/customers.js";
import { recordPayment } from "../../ledger/payments.js";
import { applySubscriptionState, type BillingInterval } from "../../ledger/subscriptions.js";
import { parseDarajaTimestamp } from "./format.js";

export type MpesaRequest = typeof mpesaRequests.$inferSelect;

export interface StkOutcome {
  state: "succeeded" | "failed" | "canceled" | "timeout";
  resultCode: string | null;
  resultDesc: string | null;
  receiptNumber?: string | null;
  amount?: number | null;
  paidAt?: Date | null;
}

export interface StkCallback {
  merchantRequestId: string;
  checkoutRequestId: string;
  resultCode: string;
  resultDesc: string;
  amount: number | null;
  receiptNumber: string | null;
  transactionDate: Date | null;
  phone: string | null;
}

interface CallbackItem {
  Name: string;
  Value?: string | number;
}

export function parseStkCallback(body: unknown): StkCallback {
  const callback = (body as { Body?: { stkCallback?: Record<string, unknown> } })?.Body?.stkCallback;
  if (!callback || typeof callback.CheckoutRequestID !== "string") {
    throw new Error("Not an STK callback");
  }
  const items = ((callback.CallbackMetadata as { Item?: CallbackItem[] } | undefined)?.Item ?? []).reduce<
    Record<string, string | number | undefined>
  >((all, item) => ({ ...all, [item.Name]: item.Value }), {});
  return {
    merchantRequestId: String(callback.MerchantRequestID ?? ""),
    checkoutRequestId: callback.CheckoutRequestID,
    resultCode: String(callback.ResultCode),
    resultDesc: String(callback.ResultDesc ?? ""),
    amount: items.Amount == null ? null : Number(items.Amount),
    receiptNumber: items.MpesaReceiptNumber == null ? null : String(items.MpesaReceiptNumber),
    transactionDate: items.TransactionDate == null ? null : parseDarajaTimestamp(items.TransactionDate),
    phone: items.PhoneNumber == null ? null : String(items.PhoneNumber),
  };
}

export function addInterval(date: Date, interval: BillingInterval, count: number): Date {
  const next = new Date(date);
  switch (interval) {
    case "day":
      next.setUTCDate(next.getUTCDate() + count);
      break;
    case "week":
      next.setUTCDate(next.getUTCDate() + 7 * count);
      break;
    case "month": {
      const day = next.getUTCDate();
      next.setUTCDate(1);
      next.setUTCMonth(next.getUTCMonth() + count);
      const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
      next.setUTCDate(Math.min(day, lastDay));
      break;
    }
    case "year":
      next.setUTCFullYear(next.getUTCFullYear() + count);
      break;
  }
  return next;
}

export async function findRequest(db: DbOrTx, checkoutRequestId: string): Promise<MpesaRequest | undefined> {
  const [request] = await db
    .select()
    .from(mpesaRequests)
    .where(eq(mpesaRequests.checkoutRequestId, checkoutRequestId))
    .for("update")
    .limit(1);
  return request;
}

export async function settleStkRequest(
  tx: Tx,
  checkoutRequestId: string,
  outcome: StkOutcome,
  reportingCurrency: string,
): Promise<{ settled: boolean; paymentId: string | null }> {
  const request = await findRequest(tx, checkoutRequestId);
  if (!request || request.status !== "pending") return { settled: false, paymentId: null };

  let state = outcome.state;
  let resultDesc = outcome.resultDesc;
  if (state === "succeeded" && outcome.amount != null && outcome.amount !== request.amount) {
    state = "failed";
    resultDesc = `Amount mismatch: requested ${request.amount}, callback reported ${outcome.amount}`;
  }

  const paidAt = outcome.paidAt ?? new Date();
  const { paymentId, changed } = await recordPayment(
    tx,
    {
      provider: "mpesa",
      externalId: state === "succeeded" && outcome.receiptNumber ? outcome.receiptNumber : request.checkoutRequestId,
      customerId: request.customerId,
      subscriptionId: request.subscriptionId,
      amountMinor: request.amount * 100,
      currency: "KES",
      status: state === "succeeded" ? "succeeded" : state === "canceled" ? "canceled" : "failed",
      method: "mpesa",
      failureCode: state === "succeeded" ? null : (outcome.resultCode ?? state),
      failureMessage: state === "succeeded" ? null : resultDesc,
      occurredAt: paidAt,
      metadata: { checkoutRequestId: request.checkoutRequestId, purpose: request.purpose, phone: request.phone },
    },
    reportingCurrency,
  );

  await tx
    .update(mpesaRequests)
    .set({
      status: state,
      resultCode: outcome.resultCode,
      resultDesc,
      receiptNumber: outcome.receiptNumber ?? null,
      paymentId,
      lastCheckedAt: new Date(),
    })
    .where(eq(mpesaRequests.id, request.id));

  if (state === "succeeded" && changed && request.subscriptionId) {
    await renewSubscription(tx, request.subscriptionId, paidAt, reportingCurrency);
  }
  return { settled: true, paymentId };
}

export async function renewSubscription(tx: Tx, subscriptionId: string, paidAt: Date, reportingCurrency: string) {
  const [subscription] = await tx.select().from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1);
  if (!subscription || subscription.provider !== "mpesa" || !subscription.externalId) return;
  const lapsed = subscription.status === "canceled" || !subscription.currentPeriodEnd;
  const start =
    lapsed || subscription.currentPeriodEnd! < paidAt ? paidAt : (subscription.currentPeriodEnd as Date);
  const now = new Date();
  await applySubscriptionState(
    tx,
    {
      provider: "mpesa",
      externalId: subscription.externalId,
      customerId: subscription.customerId,
      planId: subscription.planId,
      tier: subscription.tier,
      status: "active",
      amountMinor: subscription.amountMinor,
      currency: subscription.currency,
      interval: subscription.interval,
      intervalCount: subscription.intervalCount,
      currentPeriodStart: start,
      currentPeriodEnd: addInterval(start, subscription.interval, subscription.intervalCount),
      startedAt: subscription.startedAt,
      observedAt: now > subscription.providerUpdatedAt ? now : subscription.providerUpdatedAt,
    },
    reportingCurrency,
  );
}

export async function enforceMpesaDunning(db: Db, now: Date, graceDays: number, reportingCurrency: string) {
  const graceCutoff = new Date(now.getTime() - graceDays * 86_400_000);
  const overdue = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.provider, "mpesa"),
        sql`${subscriptions.status} in ('active', 'past_due')`,
        lt(subscriptions.currentPeriodEnd, now),
      ),
    );
  let pastDue = 0;
  let canceled = 0;
  for (const subscription of overdue) {
    const cancel = subscription.cancelAtPeriodEnd || subscription.currentPeriodEnd! < graceCutoff;
    const status = cancel ? "canceled" : "past_due";
    if (status === subscription.status) continue;
    const update = await db.transaction((tx) =>
      applySubscriptionState(
        tx,
        {
          provider: "mpesa",
          externalId: subscription.externalId!,
          customerId: subscription.customerId,
          planId: subscription.planId,
          tier: subscription.tier,
          status,
          amountMinor: subscription.amountMinor,
          currency: subscription.currency,
          interval: subscription.interval,
          intervalCount: subscription.intervalCount,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
          startedAt: subscription.startedAt,
          canceledAt: cancel ? now : null,
          observedAt: now,
        },
        reportingCurrency,
      ),
    );
    if (update.stale) continue;
    if (cancel) canceled++;
    else pastDue++;
  }
  return { pastDue, canceled };
}

export interface C2bConfirmation {
  TransID: string;
  TransTime: string;
  TransAmount: string | number;
  BillRefNumber?: string;
  MSISDN?: string;
  FirstName?: string;
  MiddleName?: string;
  LastName?: string;
}

export async function recordC2bPayment(tx: Tx, confirmation: C2bConfirmation, reportingCurrency: string) {
  const reference = confirmation.BillRefNumber?.trim();
  const [subscription] = reference
    ? await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.provider, "mpesa"), sql`upper(${subscriptions.externalId}) = upper(${reference})`))
        .limit(1)
    : [];

  const phone = confirmation.MSISDN && /^254\d{9}$/.test(confirmation.MSISDN) ? confirmation.MSISDN : null;
  const name = [confirmation.FirstName, confirmation.MiddleName, confirmation.LastName].filter(Boolean).join(" ");
  const customerId =
    subscription?.customerId ?? (phone ? await resolveCustomer(tx, { provider: "mpesa", name, phone }) : null);

  const amountMinor = Math.round(Number(confirmation.TransAmount) * 100);
  const paidAt = parseDarajaTimestamp(confirmation.TransTime);
  const { paymentId, changed } = await recordPayment(
    tx,
    {
      provider: "mpesa",
      externalId: confirmation.TransID,
      customerId,
      subscriptionId: subscription?.id ?? null,
      amountMinor,
      currency: "KES",
      status: "succeeded",
      method: "mpesa",
      occurredAt: paidAt,
      metadata: { channel: "c2b", billRef: reference ?? null },
    },
    reportingCurrency,
  );
  if (changed && subscription && amountMinor >= subscription.amountMinor) {
    await renewSubscription(tx, subscription.id, paidAt, reportingCurrency);
  }
  return { paymentId, matchedSubscription: subscription?.id ?? null };
}

export interface B2cResult {
  ResultCode: string | number;
  ResultDesc: string;
  OriginatorConversationID: string;
  ConversationID?: string;
  TransactionID?: string;
}

export async function settleB2cResult(tx: Tx, result: B2cResult) {
  const succeeded = String(result.ResultCode) === "0";
  const updated = await tx
    .update(payments)
    .set({
      status: succeeded ? "succeeded" : "failed",
      failureCode: succeeded ? null : String(result.ResultCode),
      failureMessage: succeeded ? null : result.ResultDesc,
      metadata: sql`${payments.metadata} || ${JSON.stringify({ transactionId: result.TransactionID ?? null })}::jsonb`,
    })
    .where(
      and(
        eq(payments.provider, "mpesa"),
        eq(payments.kind, "refund"),
        eq(payments.externalId, `b2c:${result.OriginatorConversationID}`),
        eq(payments.status, "pending"),
      ),
    )
    .returning({ id: payments.id });
  return updated.length > 0;
}

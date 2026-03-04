import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { subscriptionEvents, subscriptions } from "../db/schema.js";
import { monthlyAmountMinor } from "../lib/money.js";
import type { Provider } from "./customers.js";
import { toReportingMinor } from "./fx.js";

export type SubscriptionStatus = (typeof subscriptions.$inferSelect)["status"];
export type BillingInterval = (typeof subscriptions.$inferSelect)["interval"];
export type MrrMovement = (typeof subscriptionEvents.$inferSelect)["type"];

const COUNTED_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(["active", "past_due"]);

export interface SubscriptionState {
  provider: Provider;
  externalId: string;
  customerId: string;
  planId?: string | null;
  tier: string;
  status: SubscriptionStatus;
  amountMinor: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  startedAt: Date;
  canceledAt?: Date | null;
  observedAt: Date;
}

export interface SubscriptionUpdate {
  subscriptionId: string;
  stale: boolean;
  movement: MrrMovement | null;
  mrrDeltaMinor: number;
}

export function classifyMovement(
  previousMrr: number,
  nextMrr: number,
  everCounted: boolean,
): { type: MrrMovement; subscriberDelta: number } | null {
  if (previousMrr === nextMrr) return null;
  if (previousMrr === 0) return { type: everCounted ? "reactivation" : "new", subscriberDelta: 1 };
  if (nextMrr === 0) return { type: "churn", subscriberDelta: -1 };
  return { type: nextMrr > previousMrr ? "expansion" : "contraction", subscriberDelta: 0 };
}

export async function applySubscriptionState(
  db: DbOrTx,
  state: SubscriptionState,
  reportingCurrency: string,
): Promise<SubscriptionUpdate> {
  const [existing] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.provider, state.provider), eq(subscriptions.externalId, state.externalId)))
    .for("update")
    .limit(1);

  if (existing && state.observedAt.getTime() < existing.providerUpdatedAt.getTime()) {
    return { subscriptionId: existing.id, stale: true, movement: null, mrrDeltaMinor: 0 };
  }

  const counted = COUNTED_STATUSES.has(state.status) && state.amountMinor > 0;
  const currency = state.currency.toUpperCase();
  const nextNative = counted ? monthlyAmountMinor(state.amountMinor, state.interval, state.intervalCount) : 0;
  const nextMrr = counted ? await toReportingMinor(db, nextNative, currency, reportingCurrency) : 0;
  const previousNative =
    existing && existing.mrrMinor !== 0
      ? monthlyAmountMinor(existing.amountMinor, existing.interval, existing.intervalCount)
      : 0;
  const previousMrr = existing?.mrrMinor ?? 0;
  const movement = classifyMovement(previousMrr, nextMrr, existing?.everCounted ?? false);

  const values = {
    customerId: state.customerId,
    planId: state.planId ?? existing?.planId ?? null,
    provider: state.provider,
    externalId: state.externalId,
    status: state.status,
    tier: state.tier,
    amountMinor: state.amountMinor,
    currency,
    interval: state.interval,
    intervalCount: state.intervalCount,
    mrrMinor: nextMrr,
    currentPeriodStart: state.currentPeriodStart ?? null,
    currentPeriodEnd: state.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: state.cancelAtPeriodEnd ?? false,
    startedAt: existing?.startedAt ?? state.startedAt,
    canceledAt: state.status === "canceled" ? (state.canceledAt ?? state.observedAt) : null,
    everCounted: (existing?.everCounted ?? false) || nextMrr > 0,
    providerUpdatedAt: state.observedAt,
  };

  let subscriptionId: string;
  if (existing) {
    await db.update(subscriptions).set(values).where(eq(subscriptions.id, existing.id));
    subscriptionId = existing.id;
  } else {
    const [created] = await db.insert(subscriptions).values(values).returning({ id: subscriptions.id });
    subscriptionId = created!.id;
  }

  if (movement) {
    await db.insert(subscriptionEvents).values({
      subscriptionId,
      customerId: state.customerId,
      type: movement.type,
      tier: state.tier,
      mrrDeltaMinor: nextMrr - previousMrr,
      ...(existing && existing.mrrMinor !== 0 && existing.currency !== currency
        ? { nativeDeltaMinor: nextMrr - previousMrr, currency: reportingCurrency }
        : { nativeDeltaMinor: nextNative - previousNative, currency }),
      subscriberDelta: movement.subscriberDelta,
      occurredAt: movement.type === "churn" ? (state.canceledAt ?? state.observedAt) : state.observedAt,
    });
  }

  return {
    subscriptionId,
    stale: false,
    movement: movement?.type ?? null,
    mrrDeltaMinor: nextMrr - previousMrr,
  };
}

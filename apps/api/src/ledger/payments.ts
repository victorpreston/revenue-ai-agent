import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { payments } from "../db/schema.js";
import type { Provider } from "./customers.js";
import { toReportingMinor } from "./fx.js";

export type PaymentStatus = (typeof payments.$inferSelect)["status"];
export type PaymentKind = (typeof payments.$inferSelect)["kind"];
export type PaymentMethod = (typeof payments.$inferSelect)["method"];

export interface PaymentRecord {
  provider: Provider;
  externalId: string;
  kind?: PaymentKind;
  customerId?: string | null;
  subscriptionId?: string | null;
  amountMinor: number;
  currency: string;
  status: PaymentStatus;
  method: PaymentMethod;
  failureCode?: string | null;
  failureMessage?: string | null;
  occurredAt: Date;
  metadata?: Record<string, unknown>;
}

const FINAL_STATUSES: ReadonlySet<PaymentStatus> = new Set(["succeeded", "canceled"]);

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  if (from === to) return true;
  if (FINAL_STATUSES.has(from)) return false;
  if (from === "failed") return to === "succeeded";
  return true;
}

export async function recordPayment(
  db: DbOrTx,
  record: PaymentRecord,
  reportingCurrency: string,
): Promise<{ paymentId: string; changed: boolean }> {
  const kind = record.kind ?? "charge";
  const currency = record.currency.toUpperCase();
  const [existing] = await db
    .select()
    .from(payments)
    .where(
      and(eq(payments.provider, record.provider), eq(payments.externalId, record.externalId), eq(payments.kind, kind)),
    )
    .for("update")
    .limit(1);

  if (existing) {
    if (!canTransition(existing.status, record.status) || existing.status === record.status) {
      return { paymentId: existing.id, changed: false };
    }
    await db
      .update(payments)
      .set({
        status: record.status,
        failureCode: record.status === "succeeded" ? null : (record.failureCode ?? existing.failureCode),
        failureMessage: record.status === "succeeded" ? null : (record.failureMessage ?? existing.failureMessage),
        occurredAt: record.occurredAt,
        customerId: existing.customerId ?? record.customerId ?? null,
        subscriptionId: existing.subscriptionId ?? record.subscriptionId ?? null,
        metadata: { ...existing.metadata, ...record.metadata },
      })
      .where(eq(payments.id, existing.id));
    return { paymentId: existing.id, changed: true };
  }

  const amountReportingMinor = await toReportingMinor(db, record.amountMinor, currency, reportingCurrency);
  const [created] = await db
    .insert(payments)
    .values({
      provider: record.provider,
      externalId: record.externalId,
      kind,
      customerId: record.customerId ?? null,
      subscriptionId: record.subscriptionId ?? null,
      amountMinor: record.amountMinor,
      currency,
      amountReportingMinor,
      status: record.status,
      method: record.method,
      failureCode: record.failureCode ?? null,
      failureMessage: record.failureMessage ?? null,
      occurredAt: record.occurredAt,
      metadata: record.metadata ?? {},
    })
    .returning({ id: payments.id });
  return { paymentId: created!.id, changed: true };
}

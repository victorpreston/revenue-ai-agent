import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { webhookEvents } from "../db/schema.js";
import type { Provider } from "./customers.js";

export type HandlerOutcome = "processed" | "ignored";
export type InboxResult = "processed" | "ignored" | "duplicate" | "failed";

export interface InboxEvent {
  provider: Provider;
  eventId: string;
  type: string;
  payload: unknown;
}

export async function processOnce(
  db: Db,
  event: InboxEvent,
  handler: (tx: Tx) => Promise<HandlerOutcome>,
): Promise<{ result: InboxResult; error?: unknown }> {
  return db.transaction(async (tx) => {
    await tx
      .insert(webhookEvents)
      .values({ provider: event.provider, eventId: event.eventId, type: event.type, payload: event.payload })
      .onConflictDoNothing();

    const [row] = await tx
      .select()
      .from(webhookEvents)
      .where(and(eq(webhookEvents.provider, event.provider), eq(webhookEvents.eventId, event.eventId)))
      .for("update")
      .limit(1);
    if (!row) throw new Error(`Webhook event ${event.provider}/${event.eventId} vanished`);
    if (row.status === "processed" || row.status === "ignored") return { result: "duplicate" as const };

    try {
      const outcome = await tx.transaction((inner) => handler(inner));
      await tx
        .update(webhookEvents)
        .set({ status: outcome, attempts: sql`${webhookEvents.attempts} + 1`, lastError: null, processedAt: new Date() })
        .where(eq(webhookEvents.id, row.id));
      return { result: outcome };
    } catch (error) {
      await tx
        .update(webhookEvents)
        .set({
          status: "failed",
          attempts: sql`${webhookEvents.attempts} + 1`,
          lastError: error instanceof Error ? error.message : String(error),
        })
        .where(eq(webhookEvents.id, row.id));
      return { result: "failed" as const, error };
    }
  });
}

import { sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { num, query, ts } from "../db/rows.js";
import type { MrrMovement } from "../ledger/subscriptions.js";

export const DAY_MS = 86_400_000;

export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function startOfUtcMonth(date: Date, offsetMonths = 0): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offsetMonths, 1));
}

export async function mrrAt(db: DbOrTx, at: Date, tier?: string): Promise<{ mrrMinor: number; subscribers: number }> {
  const [row] = await query<{ mrr: unknown; subscribers: unknown }>(
    db,
    sql`select coalesce(sum(mrr_delta_minor), 0) as mrr, coalesce(sum(subscriber_delta), 0) as subscribers
        from subscription_events where occurred_at <= ${ts(at)} ${tier ? sql`and tier = ${tier}` : sql``}`,
  );
  return { mrrMinor: num(row?.mrr), subscribers: num(row?.subscribers) };
}

export type Flows = Record<MrrMovement, { mrrMinor: number; count: number }>;

export async function flowsBetween(db: DbOrTx, from: Date, to: Date, tier?: string): Promise<Flows> {
  const rows = await query<{ type: MrrMovement; mrr: unknown; count: unknown }>(
    db,
    sql`select type, coalesce(sum(mrr_delta_minor), 0) as mrr, count(*) as count
        from subscription_events
        where occurred_at > ${ts(from)} and occurred_at <= ${ts(to)} ${tier ? sql`and tier = ${tier}` : sql``}
        group by type`,
  );
  const flows: Flows = {
    new: { mrrMinor: 0, count: 0 },
    expansion: { mrrMinor: 0, count: 0 },
    contraction: { mrrMinor: 0, count: 0 },
    churn: { mrrMinor: 0, count: 0 },
    reactivation: { mrrMinor: 0, count: 0 },
  };
  for (const row of rows) flows[row.type] = { mrrMinor: num(row.mrr), count: num(row.count) };
  return flows;
}

export async function dailyMrrSeries(db: DbOrTx, from: Date, to: Date): Promise<{ day: Date; mrrMinor: number }[]> {
  const start = startOfUtcDay(from);
  const baseline = await mrrAt(db, new Date(start.getTime() - 1));
  const rows = await query<{ day: unknown; delta: unknown }>(
    db,
    sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD') as day, sum(mrr_delta_minor) as delta
        from subscription_events
        where occurred_at >= ${ts(start)} and occurred_at <= ${ts(to)}
        group by 1 order by 1`,
  );
  const deltas = new Map(rows.map((row) => [String(row.day), num(row.delta)]));
  const series: { day: Date; mrrMinor: number }[] = [];
  let running = baseline.mrrMinor;
  for (let day = start; day <= to; day = new Date(day.getTime() + DAY_MS)) {
    running += deltas.get(day.toISOString().slice(0, 10)) ?? 0;
    series.push({ day, mrrMinor: running });
  }
  return series;
}

export async function firstEventAt(db: DbOrTx): Promise<Date | null> {
  const [row] = await query<{ first: unknown }>(db, sql`select min(occurred_at) as first from subscription_events`);
  return row?.first ? new Date(row.first as string | Date) : null;
}

export async function monthlyFlows(
  db: DbOrTx,
  from: Date,
  to: Date,
): Promise<Map<string, Record<MrrMovement, number>>> {
  const rows = await query<{ month: unknown; type: MrrMovement; mrr: unknown }>(
    db,
    sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM') as month, type, sum(mrr_delta_minor) as mrr
        from subscription_events
        where occurred_at >= ${ts(from)} and occurred_at <= ${ts(to)}
        group by 1, 2`,
  );
  const months = new Map<string, Record<MrrMovement, number>>();
  for (const row of rows) {
    const key = String(row.month);
    const entry = months.get(key) ?? { new: 0, expansion: 0, contraction: 0, churn: 0, reactivation: 0 };
    entry[row.type] = num(row.mrr);
    months.set(key, entry);
  }
  return months;
}

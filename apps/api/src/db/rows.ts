import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "./client.js";

export async function query<T extends Record<string, unknown>>(db: DbOrTx, statement: SQL): Promise<T[]> {
  const result: unknown = await db.execute(statement);
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

export const num = (value: unknown): number => (value == null ? 0 : Number(value));

export const ts = (date: Date): SQL => sql`${date.toISOString()}::timestamptz`;

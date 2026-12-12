import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { pino } from "pino";
import postgres from "postgres";
import { loadEnv, type Env } from "../src/config/env.js";
import { connectDatabase, migrationsFolder, runMigrations, type Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";

export const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";
export const MPESA_TOKEN = "mpesa-callback-token-0123456789";
export const silentLogger = pino({ level: "silent" });

export async function createTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) {
    const name = `revagent_test_${randomBytes(6).toString("hex")}`;
    const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    await runMigrations(url.href);
    const handle = connectDatabase(url.href);
    return {
      db: handle.db,
      close: async () => {
        await handle.close();
        await admin.unsafe(`drop database if exists ${name} with (force)`);
        await admin.end();
      },
    };
  }
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return { db: db as unknown as Db, close: () => client.close() };
}

export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://unused:unused@localhost:5432/unused",
    ADMIN_API_TOKEN: ADMIN_TOKEN,
    PUBLIC_BASE_URL: "https://api.revagent.test",
    REPORTING_CURRENCY: "USD",
    ...overrides,
  });
}

export const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

export interface FakeCall {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

export type FakeRoute = (call: FakeCall) => { status?: number; body: unknown } | undefined;

export function fakeFetch(route: FakeRoute) {
  const calls: FakeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const text = typeof init?.body === "string" ? init.body : "";
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    const call = { url, method: init?.method ?? "GET", body, headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const response = route(call);
    if (!response) return new Response(JSON.stringify({ error: `No fake for ${url}` }), { status: 599 });
    return new Response(JSON.stringify(response.body), {
      status: response.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

export function sseEvents(payload: string): Record<string, unknown>[] {
  return payload
    .split("\n\n")
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => JSON.parse(chunk.slice(6)) as Record<string, unknown>);
}

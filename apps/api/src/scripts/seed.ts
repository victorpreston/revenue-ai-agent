import { sql } from "drizzle-orm";
import { connectDatabase } from "../db/client.js";
import { query } from "../db/rows.js";
import { resetData, seedDemo } from "../seed/demo.js";

if (process.env.NODE_ENV === "production") throw new Error("Refusing to seed demo data in production");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const reset = process.argv.includes("--reset");
const { db, close } = connectDatabase(url);
try {
  const [row] = await query<{ count: unknown }>(db, sql`select count(*) as count from customers`);
  if (Number(row?.count) > 0 && !reset) {
    throw new Error("The database already has customers. Run with --reset to replace them with demo data.");
  }
  if (reset) await resetData(db);
  const started = Date.now();
  const result = await seedDemo(db, {
    now: new Date(),
    reportingCurrency: (process.env.REPORTING_CURRENCY ?? "USD").toUpperCase(),
  });
  console.log(`Seeded ${result.customers} customers in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} finally {
  await close();
}

import { pino } from "pino";
import { buildApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createDeps } from "./container.js";
import { connectDatabase } from "./db/client.js";
import { startJobs } from "./jobs/scheduler.js";

const env = loadEnv();
const logger = pino({
  level: env.LOG_LEVEL,
  redact: ["req.headers.authorization", "req.headers['stripe-signature']", "req.headers['paypal-transmission-sig']"],
  ...(env.NODE_ENV === "development" ? { transport: { target: "pino-pretty" } } : {}),
});
const database = connectDatabase(env.DATABASE_URL);
const deps = await createDeps(env, database.db, logger);
deps.logger = logger;
const app = await buildApp(deps);
const stopJobs = env.JOBS_ENABLED ? startJobs(deps, logger) : async () => {};

logger.info(
  {
    stripe: Boolean(deps.stripe),
    paypal: Boolean(deps.paypal),
    mpesa: Boolean(deps.mpesa),
    ai: deps.model?.name ?? null,
    jobs: env.JOBS_ENABLED,
  },
  "Providers configured",
);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down");
  await stopJobs();
  await app.close();
  await database.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: env.HOST, port: env.PORT });

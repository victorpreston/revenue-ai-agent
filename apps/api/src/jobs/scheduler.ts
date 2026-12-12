import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { AppDeps } from "../app.js";
import type { Db } from "../db/client.js";
import { query } from "../db/rows.js";
import { enforceMpesaDunning } from "../providers/mpesa/billing.js";

interface Job {
  name: string;
  lockKey: number;
  everyMs: number;
  run: () => Promise<unknown>;
}

async function withAdvisoryLock<T>(db: Db, key: number, task: () => Promise<T>): Promise<T | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await query<{ locked: boolean }>(tx, sql`select pg_try_advisory_xact_lock(${key}) as locked`);
    if (!row?.locked) return undefined;
    return task();
  });
}

export function startJobs(deps: AppDeps, log: FastifyBaseLogger): () => Promise<void> {
  const jobs: Job[] = [];
  jobs.push({
    name: "mpesa-reconcile",
    lockKey: 7_301,
    everyMs: 60_000,
    run: async () => deps.mpesa?.reconcilePending() ?? null,
  });
  jobs.push({
    name: "mpesa-dunning",
    lockKey: 7_302,
    everyMs: 15 * 60_000,
    run: () => enforceMpesaDunning(deps.db, new Date(), deps.env.MPESA_GRACE_DAYS, deps.currency!.reporting),
  });

  const timers: NodeJS.Timeout[] = [];
  const running = new Set<Promise<unknown>>();
  let stopped = false;

  for (const job of jobs) {
    const tick = () => {
      if (stopped) return;
      const execution = withAdvisoryLock(deps.db, job.lockKey, job.run)
        .then((result) => {
          if (result !== undefined) log.debug({ job: job.name, result }, "Job finished");
        })
        .catch((error: unknown) => log.error({ err: error, job: job.name }, "Job failed"))
        .finally(() => running.delete(execution));
      running.add(execution);
    };
    timers.push(setInterval(tick, job.everyMs));
    setTimeout(tick, 5_000).unref();
  }

  return async () => {
    stopped = true;
    for (const timer of timers) clearInterval(timer);
    await Promise.allSettled([...running]);
  };
}

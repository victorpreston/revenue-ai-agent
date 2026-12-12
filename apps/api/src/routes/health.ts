import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { AppDeps } from "../app.js";

export const healthRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  app.get("/health", async () => ({ status: "ok", service: "revagent-api" }));

  app.get("/health/ready", async (_request, reply) => {
    try {
      await deps.db.execute(sql`select 1`);
    } catch {
      return reply.code(503).send({ status: "error", database: "unreachable" });
    }
    return {
      status: "ok",
      database: "connected",
      providers: {
        stripe: Boolean(deps.stripe),
        paypal: Boolean(deps.paypal),
        mpesa: Boolean(deps.mpesa),
        ai: deps.model?.name ?? null,
      },
    };
  });
};

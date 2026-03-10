import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AnalyticsService } from "../analytics/service.js";

const provider = z.enum(["stripe", "paypal", "mpesa"]);

export const analyticsRoutes: FastifyPluginAsyncZod<{ analytics: AnalyticsService }> = async (app, { analytics }) => {
  app.get("/api/metrics/summary", () => analytics.summary());

  app.get(
    "/api/metrics/mrr-trend",
    { schema: { querystring: z.object({ months: z.coerce.number().int().min(1).max(24).default(12) }) } },
    (request) => analytics.mrrTrend(request.query.months),
  );

  app.get("/api/metrics/tier-breakdown", () => analytics.tierBreakdown());

  app.get(
    "/api/metrics/at-risk-accounts",
    {
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(20),
          tier: z.string().max(64).optional(),
        }),
      },
    },
    (request) => analytics.atRiskAccounts(request.query.limit, request.query.tier),
  );

  app.get(
    "/api/metrics/revenue-by-provider",
    { schema: { querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) } },
    (request) => analytics.revenueByProvider(request.query.days),
  );

  app.get(
    "/api/metrics/failed-payments",
    {
      schema: {
        querystring: z.object({
          days: z.coerce.number().int().min(1).max(180).default(30),
          provider: provider.optional(),
        }),
      },
    },
    (request) => analytics.failedPayments(request.query.days, request.query.provider),
  );

  app.get("/api/forecast/mrr", () => analytics.forecast());

  app.get("/api/insights/anomalies", () => analytics.anomalies());
  app.get("/api/insights/signals", () => analytics.signals());
  app.get("/api/insights/churn-signals", () => analytics.churnSignals());
  app.get("/api/insights/cohort-retention", () => analytics.cohortRetention());
  app.get("/api/insights/growth-opportunities", () => analytics.growthOpportunities());
  app.get("/api/insights/segment-health", () => analytics.segmentHealth());
  app.get("/api/insights/operational-alerts", () => analytics.operationalAlerts());
  app.get("/api/insights/weekly-digest", () => analytics.weeklyDigest());
};

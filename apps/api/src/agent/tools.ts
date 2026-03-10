import { z } from "zod";
import type { AnalyticsService } from "../analytics/service.js";
import type { ToolSpec } from "./model.js";
import { actionSchema } from "./actions.js";

export type AgentName = "query" | "insights" | "forecast" | "action";

export interface ChartPayload {
  chartType: "line" | "bar" | "pie";
  data: Record<string, unknown>[];
  xKey: string;
  yKeys: string[];
}

export interface ToolOutput {
  result: unknown;
  chart?: ChartPayload;
}

export interface ToolContext {
  analytics: AnalyticsService;
  proposeActions: (actions: z.infer<typeof actionSchema>[]) => Promise<unknown>;
}

interface ToolDefinition<S extends z.ZodType> {
  name: string;
  agent: AgentName;
  label: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<ToolOutput>;
}

const define = <S extends z.ZodType>(tool: ToolDefinition<S>) => tool;

export const tools = [
  define({
    name: "get_revenue_summary",
    agent: "query",
    label: "Reading MRR, churn and NRR from the ledger",
    description:
      "Current MRR, ARR, subscribers, ARPU, NRR and churn rate, with 30-day new, expansion, contraction and churned MRR. Amounts are in the reporting currency.",
    schema: z.object({}),
    run: async (_input, ctx) => ({ result: await ctx.analytics.summary() }),
  }),
  define({
    name: "get_mrr_trend",
    agent: "query",
    label: "Building the monthly MRR waterfall",
    description: "Monthly MRR movements (new, expansion, contraction, churned) and month-end MRR.",
    schema: z.object({ months: z.number().int().min(1).max(24).default(12) }),
    run: async (input, ctx) => {
      const trend = await ctx.analytics.mrrTrend(input.months);
      return { result: trend, chart: { chartType: "line", data: trend, xKey: "month", yKeys: ["total"] } };
    },
  }),
  define({
    name: "get_revenue_by_provider",
    agent: "query",
    label: "Splitting collected revenue by Stripe, PayPal and M-Pesa",
    description:
      "Cash collected, refunded and failed payments per payment provider (stripe, paypal, mpesa) over a trailing window.",
    schema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
    run: async (input, ctx) => {
      const rows = await ctx.analytics.revenueByProvider(input.days);
      return { result: rows, chart: { chartType: "bar", data: rows, xKey: "provider", yKeys: ["collected", "refunded"] } };
    },
  }),
  define({
    name: "get_tier_breakdown",
    agent: "query",
    label: "Breaking MRR down by plan tier",
    description: "Active subscribers, MRR and ARPU by plan tier.",
    schema: z.object({}),
    run: async (_input, ctx) => {
      const tiers = await ctx.analytics.tierBreakdown();
      return { result: tiers, chart: { chartType: "pie", data: tiers, xKey: "tier", yKeys: ["mrr"] } };
    },
  }),
  define({
    name: "list_failed_payments",
    agent: "query",
    label: "Listing failed payments",
    description:
      "Failed payment attempts with customer, provider, amount, failure code and the RevAgent paymentId needed to propose a retry.",
    schema: z.object({
      days: z.number().int().min(1).max(180).default(30),
      provider: z.enum(["stripe", "paypal", "mpesa"]).optional(),
    }),
    run: async (input, ctx) => ({ result: await ctx.analytics.failedPayments(input.days, input.provider) }),
  }),
  define({
    name: "get_at_risk_accounts",
    agent: "insights",
    label: "Scoring accounts for churn risk",
    description:
      "Subscriptions ranked by churn risk from payment signals (past due, failed payments, scheduled cancellation, disputes, downgrades, M-Pesa renewals due). Includes subscription ids.",
    schema: z.object({ limit: z.number().int().min(1).max(50).default(10), tier: z.string().optional() }),
    run: async (input, ctx) => ({ result: await ctx.analytics.atRiskAccounts(input.limit, input.tier) }),
  }),
  define({
    name: "detect_anomalies",
    agent: "insights",
    label: "Comparing this week against the last 12 weeks",
    description: "Weekly z-score anomalies in churned, contraction and new MRR, failed payments and refunds.",
    schema: z.object({}),
    run: async (_input, ctx) => ({ result: await ctx.analytics.anomalies() }),
  }),
  define({
    name: "get_churn_signals",
    agent: "insights",
    label: "Counting early churn signals",
    description: "How many accounts and how much MRR sit behind each early churn signal.",
    schema: z.object({}),
    run: async (_input, ctx) => ({ result: await ctx.analytics.churnSignals() }),
  }),
  define({
    name: "forecast_mrr",
    agent: "forecast",
    label: "Fitting a Holt trend model to daily MRR",
    description: "30, 60 and 90 day MRR forecast with 80% and 95% prediction intervals.",
    schema: z.object({}),
    run: async (_input, ctx) => {
      const forecast = await ctx.analytics.forecast();
      return {
        result: forecast,
        chart: forecast.data.length
          ? { chartType: "line", data: forecast.data, xKey: "month", yKeys: ["actual", "p50"] }
          : undefined,
      };
    },
  }),
  define({
    name: "propose_actions",
    agent: "action",
    label: "Preparing actions for human approval",
    description:
      "Propose billing actions. Nothing runs until a person approves them in the UI. Use ids returned by other tools; never invent them.",
    schema: z.object({ actions: z.array(actionSchema).min(1).max(10) }),
    run: async (input, ctx) => ({ result: await ctx.proposeActions(input.actions) }),
  }),
];

export type AnyTool = (typeof tools)[number];

export function toolSpecs(): ToolSpec[] {
  return tools.map((tool) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
    return { name: tool.name, description: tool.description, inputSchema: schema };
  });
}

export function findTool(name: string): AnyTool | undefined {
  return tools.find((tool) => tool.name === name);
}

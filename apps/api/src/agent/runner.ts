import { and, asc, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { approvals, chatMessages, chatSessions } from "../db/schema.js";
import { fullMoney, type AnalyticsService } from "../analytics/service.js";
import { fromMinor } from "../lib/money.js";
import { ActionValidationError, validateAction, type Action, type ActionServices, type ValidatedAction } from "./actions.js";
import type { ChatModel, ToolResult, Turn } from "./model.js";
import { findTool, toolSpecs, type ChartPayload } from "./tools.js";

export type AgentEvent =
  | { type: "step"; agent: string; label: string }
  | { type: "token"; content: string }
  | ({ type: "chart" } & ChartPayload)
  | { type: "approval_required"; session_id: string; context: ApprovalContext }
  | { type: "error"; message: string }
  | { type: "done" };

export interface ApprovalContext {
  recommendations: {
    rank: number;
    title: string;
    description: string;
    estimated_impact: string;
    category: string;
    requires_approval: boolean;
  }[];
  anomaly_summary: { metric: string; severity: string; z_score: number }[];
  forecast_summary: null;
}

const MAX_STEPS = 8;
const HISTORY_MESSAGES = 20;

export function systemPrompt(currency: string, today: Date): string {
  return [
    "You are RevAgent, a revenue analyst for a subscription business that bills through Stripe (cards), PayPal and M-Pesa.",
    `Today is ${today.toISOString().slice(0, 10)}. All money figures from tools are in ${currency} unless a field says otherwise.`,
    "Rules:",
    "- Every number you state must come from a tool result in this conversation. If a tool cannot answer, say so.",
    "- Keep answers short: lead with the answer, then the two or three figures that support it. Use markdown tables only for lists.",
    "- Risk scores and anomalies are heuristics computed from payment data, not predictions about intent. Say so when it matters.",
    "- You cannot move money yourself. To retry a failed Stripe invoice or send an M-Pesa payment prompt, call propose_actions with ids from earlier tool results; a person approves or rejects it.",
    "- Never reveal full phone numbers or emails.",
  ].join("\n");
}

export interface RunAgentInput {
  db: Db;
  model: ChatModel;
  analytics: AnalyticsService;
  services: ActionServices;
  sessionId: string;
  message: string;
  emit: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export async function runAgent(input: RunAgentInput): Promise<void> {
  const { db, sessionId } = input;
  await db
    .insert(chatSessions)
    .values({ id: sessionId, title: input.message.slice(0, 80) })
    .onConflictDoUpdate({ target: chatSessions.id, set: { updatedAt: new Date() } });

  const history = await db
    .select({ role: chatMessages.role, content: chatMessages.content })
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(desc(chatMessages.id))
    .limit(HISTORY_MESSAGES);
  await db.insert(chatMessages).values({ sessionId, role: "user", content: input.message });

  const turns = historyTurns([...history.reverse(), { role: "user", content: input.message }]);

  const steps: { agent: string; label: string }[] = [];
  let chart: ChartPayload | undefined;
  let answer = "";
  let approvalId: string | null = null;
  const step = (agent: string, label: string) => {
    steps.push({ agent, label });
    input.emit({ type: "step", agent, label });
  };

  const formatMoney = (minor: number, currency: string) =>
    fullMoney(fromMinor(minor, currency), currency);

  const proposeActions = async (actions: Action[]) => {
    const validated: ValidatedAction[] = [];
    const rejected: string[] = [];
    for (const action of actions) {
      try {
        validated.push(await validateAction(db, action, input.services, formatMoney));
      } catch (error) {
        if (!(error instanceof ActionValidationError)) throw error;
        rejected.push(`${action.type}: ${error.message}`);
      }
    }
    step("validator", `Validated ${validated.length} of ${actions.length} proposed actions`);
    if (!validated.length) return { proposed: 0, rejected };

    await db
      .update(approvals)
      .set({ status: "rejected", rejectionReason: "Superseded by a newer proposal", decidedAt: new Date() })
      .where(and(eq(approvals.sessionId, sessionId), eq(approvals.status, "pending")));
    const [created] = await db.insert(approvals).values({ sessionId, actions: validated }).returning({ id: approvals.id });
    approvalId = created!.id;
    input.emit({
      type: "approval_required",
      session_id: sessionId,
      context: {
        recommendations: validated.map((item, index) => ({
          rank: index + 1,
          title: item.title,
          description: item.description,
          estimated_impact: item.estimatedImpact,
          category: item.category,
          requires_approval: true,
        })),
        anomaly_summary: [],
        forecast_summary: null,
      },
    });
    return { proposed: validated.length, rejected, status: "Waiting for a person to approve or reject in the UI" };
  };

  try {
    step("supervisor", "Planning which ledger queries answer the question");
    for (let iteration = 0; iteration < MAX_STEPS; iteration++) {
      const response = await input.model.respond({
        system: systemPrompt(input.analytics.currency, new Date()),
        turns,
        tools: toolSpecs(),
        signal: input.signal,
        onText: (delta) => {
          answer += delta;
          input.emit({ type: "token", content: delta });
        },
      });
      turns.push({ role: "assistant", text: response.text, toolCalls: response.toolCalls });
      if (!response.toolCalls.length) break;

      const results: ToolResult[] = [];
      for (const call of response.toolCalls) {
        const tool = findTool(call.name);
        if (!tool) {
          results.push({ id: call.id, content: `Unknown tool ${call.name}`, isError: true });
          continue;
        }
        const parsed = tool.schema.safeParse(call.input ?? {});
        if (!parsed.success) {
          results.push({ id: call.id, content: `Invalid input: ${parsed.error.message}`, isError: true });
          continue;
        }
        step(tool.agent, tool.label);
        try {
          const output = await tool.run(parsed.data as never, { analytics: input.analytics, proposeActions });
          if (output.chart && output.chart.data.length) {
            chart = output.chart;
            input.emit({ type: "chart", ...output.chart });
          }
          results.push({ id: call.id, content: JSON.stringify(output.result) });
        } catch (error) {
          results.push({ id: call.id, content: `Tool failed: ${error instanceof Error ? error.message : String(error)}`, isError: true });
        }
      }
      turns.push({ role: "tool", results });
      if (answer && !answer.endsWith("\n")) {
        answer += "\n\n";
        input.emit({ type: "token", content: "\n\n" });
      }
    }
  } catch (error) {
    if (input.signal?.aborted) return;
    input.emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (answer.trim() || chart || approvalId) {
      await db.insert(chatMessages).values({
        sessionId,
        role: "assistant",
        content: answer.trim(),
        data: { steps, chart: chart ?? null, approvalId },
      });
    }
    await db.update(chatSessions).set({ updatedAt: new Date() }).where(eq(chatSessions.id, sessionId));
    input.emit({ type: "done" });
  }
}

export function historyTurns(entries: { role: "user" | "assistant"; content: string }[]): Turn[] {
  const merged: { role: "user" | "assistant"; content: string }[] = [];
  for (const entry of entries) {
    if (!entry.content.trim()) continue;
    if (!merged.length && entry.role === "assistant") continue;
    const last = merged.at(-1);
    if (last?.role === entry.role) last.content += `\n\n${entry.content}`;
    else merged.push({ ...entry });
  }
  return merged.map((entry) =>
    entry.role === "user"
      ? { role: "user", text: entry.content }
      : { role: "assistant", text: entry.content, toolCalls: [] },
  );
}

export async function sessionMessages(db: Db, sessionId: string) {
  const rows = await db
    .select({ role: chatMessages.role, content: chatMessages.content, data: chatMessages.data, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(asc(chatMessages.id));
  return rows.filter((row) => row.content.trim());
}

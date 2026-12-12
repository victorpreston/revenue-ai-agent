import { desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AnalyticsService } from "../analytics/service.js";
import { decideApproval } from "../agent/actions.js";
import { runAgent, sessionMessages, type AgentEvent } from "../agent/runner.js";
import type { AppDeps } from "../app.js";
import { approvals, chatSessions } from "../db/schema.js";

const sessionId = z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const chatRoutes: FastifyPluginAsyncZod<{ deps: AppDeps; analytics: AnalyticsService }> = async (
  app,
  { deps, analytics },
) => {
  const services = {
    get stripe() {
      return deps.stripe;
    },
    get mpesa() {
      return deps.mpesa;
    },
  };

  app.post(
    "/api/chat",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: { body: z.object({ message: z.string().trim().min(1).max(4000), session_id: sessionId }) },
    },
    async (request, reply) => {
      if (!deps.model) {
        return reply.code(503).send({ error: "No AI model is configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY." });
      }
      const controller = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) controller.abort();
      });
      reply.hijack();
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const emit = (event: AgentEvent) => {
        if (!reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      try {
        await runAgent({
          db: deps.db,
          model: deps.model,
          analytics,
          services,
          sessionId: request.body.session_id,
          message: request.body.message,
          emit,
          signal: controller.signal,
        });
      } catch (error) {
        request.log.error({ err: error }, "Chat run failed");
        emit({ type: "error", message: "The assistant failed to answer. Check the server logs." });
        emit({ type: "done" });
      } finally {
        reply.raw.end();
      }
    },
  );

  app.get("/api/chat/sessions", async () => {
    const sessions = await deps.db.select().from(chatSessions).orderBy(desc(chatSessions.updatedAt)).limit(50);
    return sessions.map((session) => ({
      session_id: session.id,
      title: session.title,
      created_at: session.createdAt.toISOString(),
      updated_at: session.updatedAt.toISOString(),
    }));
  });

  app.get("/api/chat/sessions/:id/messages", { schema: { params: z.object({ id: sessionId }) } }, async (request) => {
    const messages = await sessionMessages(deps.db, request.params.id);
    return {
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
        created_at: message.createdAt.toISOString(),
      })),
    };
  });

  app.delete("/api/chat/sessions/:id", { schema: { params: z.object({ id: sessionId }) } }, async (request, reply) => {
    const deleted = await deps.db
      .delete(chatSessions)
      .where(eq(chatSessions.id, request.params.id))
      .returning({ id: chatSessions.id });
    if (!deleted.length) return reply.code(404).send({ error: "Session not found" });
    return { ok: true };
  });

  app.get(
    "/api/approvals",
    { schema: { querystring: z.object({ status: z.enum(["pending", "rejected", "executed", "failed"]).optional() }) } },
    async (request) => {
      const rows = await deps.db
        .select({ approval: approvals, title: chatSessions.title })
        .from(approvals)
        .innerJoin(chatSessions, eq(chatSessions.id, approvals.sessionId))
        .where(request.query.status ? eq(approvals.status, request.query.status) : undefined)
        .orderBy(desc(approvals.createdAt))
        .limit(100);
      return rows.map(({ approval, title }) => ({
        id: approval.id,
        sessionId: approval.sessionId,
        question: title,
        status: approval.status,
        actions: (approval.actions as { title: string; description: string; estimatedImpact: string; category: string }[]).map(
          (action) => ({
            title: action.title,
            description: action.description,
            estimatedImpact: action.estimatedImpact,
            category: action.category,
          }),
        ),
        results: (approval.result as { ok: boolean; message: string }[] | null) ?? [],
        rejectionReason: approval.rejectionReason,
        createdAt: approval.createdAt.toISOString(),
        decidedAt: approval.decidedAt?.toISOString() ?? null,
      }));
    },
  );

  app.post(
    "/api/approve/:id",
    {
      schema: {
        params: z.object({ id: sessionId }),
        body: z.object({
          approved: z.boolean(),
          modified_action: z.string().max(2000).nullish(),
          rejection_reason: z.string().max(2000).nullish(),
        }),
      },
    },
    async (request, reply) => {
      const outcome = await decideApproval(
        deps.db,
        {
          sessionId: request.params.id,
          approved: request.body.approved,
          rejectionReason: request.body.rejection_reason,
          actor: "dashboard",
        },
        services,
      );
      if (!outcome) return reply.code(404).send({ error: "No pending approval for this session" });
      return outcome;
    },
  );
};

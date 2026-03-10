import { timingSafeEqual } from "node:crypto";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { AnalyticsService } from "./analytics/service.js";
import type { ChatModel } from "./agent/model.js";
import type { Env } from "./config/env.js";
import type { Db } from "./db/client.js";
import { MissingFxRateError } from "./ledger/fx.js";
import type { MpesaGateway } from "./providers/mpesa/gateway.js";
import { DuplicateRequestError } from "./providers/mpesa/gateway.js";
import { InvalidPhoneError } from "./providers/mpesa/format.js";
import type { CertificateFetcher } from "./providers/paypal/signature.js";
import type { PaypalService } from "./providers/paypal/service.js";
import { SecretBox } from "./settings/secret-box.js";
import { SettingsError, SettingsService } from "./settings/service.js";
import type { StripeService } from "./providers/stripe/service.js";
import { adminRoutes } from "./routes/admin.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { chatRoutes } from "./routes/chat.js";
import { checkoutRoutes } from "./routes/checkout.js";
import { healthRoutes } from "./routes/health.js";
import { settingsRoutes } from "./routes/settings.js";
import { webhookRoutes } from "./routes/webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface AppDeps {
  env: Env;
  db: Db;
  stripe?: StripeService;
  paypal?: {
    service: PaypalService;
    fetchCertificate: CertificateFetcher;
    webhookId: string;
    clientId?: string;
    environment?: "sandbox" | "live";
  };
  currency?: { reporting: string };
  settings?: SettingsService;
  mpesa?: MpesaGateway;
  model?: ChatModel;
  logger?: FastifyBaseLogger;
  now?: () => Date;
}

export type App = FastifyInstance;

export class HttpProblem extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildApp(deps: AppDeps): Promise<App> {
  const app = Fastify({
    ...(deps.logger ? { loggerInstance: deps.logger } : { logger: false }),
    trustProxy: deps.env.TRUST_PROXY,
    bodyLimit: 1_048_576,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    request.rawBody = body as Buffer;
    if (!(body as Buffer).length) return done(null, {});
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      done(new HttpProblem(400, "Body is not valid JSON"), undefined);
    }
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: deps.env.CORS_ORIGINS.length ? deps.env.CORS_ORIGINS : false,
    methods: ["GET", "POST", "PUT", "DELETE"],
  });
  await app.register(rateLimit, { global: false });

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0]!;
    if (!path.startsWith("/api/") || path.startsWith("/api/public/")) return;
    if (!tokenMatches(request.headers.authorization, deps.env.ADMIN_API_TOKEN)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.code(400).send({ error: "Invalid request", details: error.validation.map((issue) => issue.message) });
    }
    if (error instanceof HttpProblem) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof InvalidPhoneError) return reply.code(400).send({ error: error.message });
    if (error instanceof DuplicateRequestError) return reply.code(409).send({ error: error.message });
    if (error instanceof MissingFxRateError) return reply.code(422).send({ error: error.message });
    if (error instanceof SettingsError) return reply.code(400).send({ error: error.message });
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: (error as Error).message });
    }
    request.log.error({ err: error }, "Unhandled error");
    return reply.code(500).send({ error: "Internal server error" });
  });

  const currency = (deps.currency ??= { reporting: deps.env.REPORTING_CURRENCY });
  deps.settings ??= new SettingsService(
    deps.db,
    deps.env,
    deps.env.SETTINGS_ENCRYPTION_KEY ? SecretBox.fromString(deps.env.SETTINGS_ENCRYPTION_KEY) : null,
  );
  const analytics = new AnalyticsService(deps.db, {
    currency: () => currency.reporting,
    mpesaGraceDays: deps.env.MPESA_GRACE_DAYS,
    now: deps.now,
  });

  await app.register(healthRoutes, { deps });
  await app.register(analyticsRoutes, { analytics });
  await app.register(chatRoutes, { deps, analytics });
  await app.register(adminRoutes, { deps });
  await app.register(settingsRoutes, { deps });
  await app.register(checkoutRoutes, { deps });
  await app.register(webhookRoutes, { deps });

  return app;
}

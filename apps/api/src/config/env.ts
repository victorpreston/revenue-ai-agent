import { z } from "zod";

const optional = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const bool = z
  .enum(["true", "false", "1", "0"])
  .default("false")
  .transform((value) => value === "true" || value === "1");

const csv = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().url(),
  ADMIN_API_TOKEN: z.string().min(32, "ADMIN_API_TOKEN must be at least 32 characters"),
  CORS_ORIGINS: csv,
  PUBLIC_BASE_URL: z.string().url(),
  REPORTING_CURRENCY: z
    .string()
    .length(3)
    .transform((value) => value.toUpperCase())
    .default("USD"),
  JOBS_ENABLED: bool,
  TRUST_PROXY: bool,
  MPESA_GRACE_DAYS: z.coerce.number().int().min(0).max(60).default(7),

  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  STRIPE_PUBLISHABLE_KEY: optional,
  SETTINGS_ENCRYPTION_KEY: optional,

  PAYPAL_CLIENT_ID: optional,
  PAYPAL_CLIENT_SECRET: optional,
  PAYPAL_WEBHOOK_ID: optional,
  PAYPAL_ENVIRONMENT: z.enum(["sandbox", "live"]).default("sandbox"),

  MPESA_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
  MPESA_CONSUMER_KEY: optional,
  MPESA_CONSUMER_SECRET: optional,
  MPESA_SHORTCODE: optional,
  MPESA_PASSKEY: optional,
  MPESA_TRANSACTION_TYPE: z.enum(["CustomerPayBillOnline", "CustomerBuyGoodsOnline"]).default("CustomerPayBillOnline"),
  MPESA_PARTY_B: optional,
  MPESA_CALLBACK_TOKEN: optional,
  MPESA_ALLOWED_IPS: csv,
  MPESA_INITIATOR_NAME: optional,
  MPESA_INITIATOR_PASSWORD: optional,
  MPESA_CERT_PATH: optional,
  MPESA_AUTO_RENEW: bool,

  AI_PROVIDER: z.enum(["anthropic", "openai"]).default("anthropic"),
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-5"),
  OPENAI_API_KEY: optional,
  OPENAI_MODEL: optional,
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  if (env.STRIPE_SECRET_KEY && (!env.STRIPE_WEBHOOK_SECRET || !env.STRIPE_PUBLISHABLE_KEY)) {
    throw new Error("STRIPE_WEBHOOK_SECRET and STRIPE_PUBLISHABLE_KEY are required when STRIPE_SECRET_KEY is set");
  }
  if (env.PAYPAL_CLIENT_ID && (!env.PAYPAL_CLIENT_SECRET || !env.PAYPAL_WEBHOOK_ID)) {
    throw new Error("PAYPAL_CLIENT_SECRET and PAYPAL_WEBHOOK_ID are required when PAYPAL_CLIENT_ID is set");
  }
  if (env.MPESA_CONSUMER_KEY) {
    const missing = (["MPESA_CONSUMER_SECRET", "MPESA_SHORTCODE", "MPESA_PASSKEY", "MPESA_CALLBACK_TOKEN"] as const).filter(
      (key) => !env[key],
    );
    if (missing.length) {
      throw new Error(`${missing.join(", ")} required when MPESA_CONSUMER_KEY is set`);
    }
    if ((env.MPESA_CALLBACK_TOKEN ?? "").length < 24) {
      throw new Error("MPESA_CALLBACK_TOKEN must be at least 24 characters");
    }
  }
  if (env.AI_PROVIDER === "openai" && env.OPENAI_API_KEY && !env.OPENAI_MODEL) {
    throw new Error("OPENAI_MODEL is required when AI_PROVIDER is openai");
  }
  return env;
}

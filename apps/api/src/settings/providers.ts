import { z } from "zod";
import type { Env } from "../config/env.js";

const required = z.string().trim().min(1);
const optional = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional();

export const providerSchemas = {
  stripe: z.object({
    secretKey: required.regex(/^(sk|rk)_(test|live)_/, "Use a secret (sk_) or restricted (rk_) key"),
    webhookSecret: required.regex(/^whsec_/, "Webhook signing secrets start with whsec_"),
    publishableKey: required.regex(/^pk_(test|live)_/, "Publishable keys start with pk_"),
  }),
  paypal: z.object({
    environment: z.enum(["sandbox", "live"]),
    clientId: required,
    clientSecret: required,
    webhookId: required,
  }),
  mpesa: z.object({
    environment: z.enum(["sandbox", "production"]),
    consumerKey: required,
    consumerSecret: required,
    shortcode: required.regex(/^\d{5,7}$/, "Shortcodes are 5 to 7 digits"),
    passkey: required,
    transactionType: z.enum(["CustomerPayBillOnline", "CustomerBuyGoodsOnline"]),
    partyB: optional,
    callbackToken: z.string().min(24),
    allowedIps: z.array(z.union([z.ipv4(), z.ipv6()])).default([]),
    initiatorName: optional,
    initiatorPassword: optional,
    certificate: optional,
  }),
};

export type ProviderName = keyof typeof providerSchemas;
export type ProviderSettings = { [K in ProviderName]: z.infer<(typeof providerSchemas)[K]> };

export const SECRET_FIELDS: { [K in ProviderName]: readonly (keyof ProviderSettings[K])[] } = {
  stripe: ["secretKey", "webhookSecret"],
  paypal: ["clientSecret"],
  mpesa: ["consumerKey", "consumerSecret", "passkey", "callbackToken", "initiatorPassword"],
};

export const PROVIDERS: readonly ProviderName[] = ["stripe", "paypal", "mpesa"];

export function providerSettingsFromEnv<K extends ProviderName>(provider: K, env: Env): ProviderSettings[K] | null {
  const candidate: Record<ProviderName, unknown> = {
    stripe: env.STRIPE_SECRET_KEY
      ? {
          secretKey: env.STRIPE_SECRET_KEY,
          webhookSecret: env.STRIPE_WEBHOOK_SECRET,
          publishableKey: env.STRIPE_PUBLISHABLE_KEY,
        }
      : null,
    paypal: env.PAYPAL_CLIENT_ID
      ? {
          environment: env.PAYPAL_ENVIRONMENT,
          clientId: env.PAYPAL_CLIENT_ID,
          clientSecret: env.PAYPAL_CLIENT_SECRET,
          webhookId: env.PAYPAL_WEBHOOK_ID,
        }
      : null,
    mpesa: env.MPESA_CONSUMER_KEY
      ? {
          environment: env.MPESA_ENVIRONMENT,
          consumerKey: env.MPESA_CONSUMER_KEY,
          consumerSecret: env.MPESA_CONSUMER_SECRET,
          shortcode: env.MPESA_SHORTCODE,
          passkey: env.MPESA_PASSKEY,
          transactionType: env.MPESA_TRANSACTION_TYPE,
          partyB: env.MPESA_PARTY_B,
          callbackToken: env.MPESA_CALLBACK_TOKEN,
          allowedIps: env.MPESA_ALLOWED_IPS,
          initiatorName: env.MPESA_INITIATOR_NAME,
          initiatorPassword: env.MPESA_INITIATOR_PASSWORD,
        }
      : null,
  };
  const value = candidate[provider];
  if (!value) return null;
  const parsed = providerSchemas[provider].safeParse(value);
  return parsed.success ? (parsed.data as ProviderSettings[K]) : null;
}

export function maskSecret(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return "••••";
  return `${value.slice(0, Math.min(8, value.length - 4))}••••${value.slice(-4)}`;
}

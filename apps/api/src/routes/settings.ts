import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpProblem, type AppDeps } from "../app.js";
import { auditLog } from "../db/schema.js";
import { changeReportingCurrency, listCurrencies, removeCurrency, setRate } from "../settings/currency.js";
import { maskSecret, PROVIDERS, SECRET_FIELDS, type ProviderName } from "../settings/providers.js";
import { loadProvider } from "../settings/registry.js";

interface FieldSpec {
  name: string;
  label: string;
  type: "text" | "secret" | "select" | "textarea" | "list";
  required: boolean;
  options?: string[];
  help?: string;
}

const FIELDS: Record<ProviderName, FieldSpec[]> = {
  stripe: [
    { name: "publishableKey", label: "Publishable key", type: "text", required: true, help: "Starts with pk_test_ or pk_live_" },
    { name: "secretKey", label: "Secret key", type: "secret", required: true, help: "Starts with sk_ or a restricted rk_ key" },
    { name: "webhookSecret", label: "Webhook signing secret", type: "secret", required: true, help: "Shown when you create the webhook endpoint in Stripe" },
  ],
  paypal: [
    { name: "environment", label: "Environment", type: "select", options: ["sandbox", "live"], required: true },
    { name: "clientId", label: "Client ID", type: "text", required: true },
    { name: "clientSecret", label: "Client secret", type: "secret", required: true },
    { name: "webhookId", label: "Webhook ID", type: "text", required: true, help: "The ID PayPal shows for the webhook you create" },
  ],
  mpesa: [
    { name: "environment", label: "Environment", type: "select", options: ["sandbox", "production"], required: true },
    { name: "consumerKey", label: "Consumer key", type: "secret", required: true },
    { name: "consumerSecret", label: "Consumer secret", type: "secret", required: true },
    { name: "shortcode", label: "Business shortcode", type: "text", required: true, help: "Your paybill or head office number" },
    { name: "passkey", label: "Lipa na M-Pesa passkey", type: "secret", required: true },
    {
      name: "transactionType",
      label: "Account type",
      type: "select",
      options: ["CustomerPayBillOnline", "CustomerBuyGoodsOnline"],
      required: true,
      help: "Paybill or Buy Goods (till)",
    },
    { name: "partyB", label: "Till number", type: "text", required: false, help: "Only for Buy Goods accounts" },
    { name: "allowedIps", label: "Allowed callback IPs", type: "list", required: false, help: "Comma separated. Leave empty to rely on the secret callback URL" },
    { name: "initiatorName", label: "B2C initiator name", type: "text", required: false, help: "Only needed for refunds" },
    { name: "initiatorPassword", label: "B2C initiator password", type: "secret", required: false },
    { name: "certificate", label: "Safaricom certificate (PEM)", type: "textarea", required: false, help: "Only needed for refunds" },
  ],
};

const STRIPE_EVENTS = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "refund.created",
  "refund.updated",
  "charge.dispute.created",
  "charge.dispute.closed",
];
const PAYPAL_EVENTS = ["BILLING.SUBSCRIPTION.*", "PAYMENT.SALE.*", "PAYMENT.CAPTURE.*"];

const providerParam = z.object({ provider: z.enum(["stripe", "paypal", "mpesa"]) });
const currencyParam = z.object({ currency: z.string().regex(/^[A-Za-z]{3}$/) });

export const settingsRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  const settings = deps.settings!;
  const base = deps.env.PUBLIC_BASE_URL.replace(/\/$/, "");

  const providerView = async (provider: ProviderName) => {
    let effective: Awaited<ReturnType<typeof settings.effective>> = null;
    let error: string | null = null;
    try {
      effective = await settings.effective(provider);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const values = (effective?.settings ?? {}) as Record<string, unknown>;
    const secretFields = SECRET_FIELDS[provider] as readonly string[];
    const webhooks =
      provider === "stripe"
        ? [{ label: "Webhook endpoint", url: `${base}/webhooks/stripe`, events: STRIPE_EVENTS }]
        : provider === "paypal"
          ? [{ label: "Webhook endpoint", url: `${base}/webhooks/paypal`, events: PAYPAL_EVENTS }]
          : typeof values.callbackToken === "string"
            ? [
                { label: "STK push callback (set automatically)", url: `${base}/webhooks/mpesa/${values.callbackToken}/stk`, events: [] },
                { label: "C2B confirmation URL", url: `${base}/webhooks/mpesa/${values.callbackToken}/c2b/confirmation`, events: [] },
                { label: "C2B validation URL", url: `${base}/webhooks/mpesa/${values.callbackToken}/c2b/validation`, events: [] },
              ]
            : [];
    return {
      provider,
      connected: Boolean(effective) && Boolean(deps[provider]),
      source: effective?.source ?? null,
      error,
      fields: FIELDS[provider].map((field) => {
        const raw = values[field.name];
        const value = Array.isArray(raw) ? raw.join(", ") : typeof raw === "string" ? raw : "";
        return {
          ...field,
          value: secretFields.includes(field.name) ? null : field.name === "certificate" && value ? "(saved)" : value,
          masked: secretFields.includes(field.name) ? maskSecret(typeof raw === "string" ? raw : undefined) : null,
        };
      }),
      webhooks,
    };
  };

  app.get("/api/settings", async () => ({
    encryptionReady: settings.encryptionReady,
    publicBaseUrl: base,
    providers: await Promise.all(PROVIDERS.map(providerView)),
    currency: await listCurrencies(deps.db, deps.currency!.reporting),
  }));

  app.put(
    "/api/settings/providers/:provider",
    { schema: { params: providerParam, body: z.record(z.string(), z.union([z.string().max(10_000), z.null()])) } },
    async (request) => {
      const { provider } = request.params;
      const input: Record<string, unknown> = { ...request.body };
      if (provider === "mpesa" && typeof input.allowedIps === "string") {
        input.allowedIps = input.allowedIps
          .split(",")
          .map((ip) => ip.trim())
          .filter(Boolean);
      }
      if (input.certificate === "(saved)") delete input.certificate;
      await settings.save(provider, input);
      await loadProvider(deps, settings, provider, request.log);
      await deps.db.insert(auditLog).values({ actor: "settings", action: "provider.saved", subject: provider, details: {} });
      return providerView(provider);
    },
  );

  app.delete("/api/settings/providers/:provider", { schema: { params: providerParam } }, async (request) => {
    const { provider } = request.params;
    await settings.remove(provider);
    await loadProvider(deps, settings, provider, request.log);
    await deps.db.insert(auditLog).values({ actor: "settings", action: "provider.removed", subject: provider, details: {} });
    return providerView(provider);
  });

  app.post("/api/settings/providers/:provider/test", { schema: { params: providerParam } }, async (request) => {
    const { provider } = request.params;
    try {
      if (provider === "stripe") {
        if (!deps.stripe) throw new HttpProblem(400, "Stripe is not connected");
        const { livemode } = await deps.stripe.verifyCredentials();
        return { ok: true, message: `Connected to Stripe in ${livemode ? "live" : "test"} mode` };
      }
      if (provider === "paypal") {
        if (!deps.paypal) throw new HttpProblem(400, "PayPal is not connected");
        await deps.paypal.service.verifyCredentials();
        return { ok: true, message: `PayPal accepted the credentials (${deps.paypal.environment ?? "sandbox"})` };
      }
      if (!deps.mpesa) throw new HttpProblem(400, "M-Pesa is not connected");
      await deps.mpesa.client.verifyCredentials();
      return { ok: true, message: "Daraja accepted the consumer key and secret" };
    } catch (error) {
      if (error instanceof HttpProblem) throw error;
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/api/settings/currencies", () => listCurrencies(deps.db, deps.currency!.reporting));

  app.put(
    "/api/settings/currencies/:currency",
    { schema: { params: currencyParam, body: z.object({ rateToReporting: z.number().positive().finite() }) } },
    async (request) => {
      await setRate(deps.db, deps.currency!.reporting, request.params.currency, request.body.rateToReporting);
      return listCurrencies(deps.db, deps.currency!.reporting);
    },
  );

  app.delete("/api/settings/currencies/:currency", { schema: { params: currencyParam } }, async (request) => {
    await removeCurrency(deps.db, deps.currency!.reporting, request.params.currency);
    return listCurrencies(deps.db, deps.currency!.reporting);
  });

  app.put(
    "/api/settings/reporting-currency",
    { schema: { body: z.object({ currency: z.string().regex(/^[A-Za-z]{3}$/) }) } },
    async (request) => {
      const target = request.body.currency.toUpperCase();
      await changeReportingCurrency(deps.db, settings, deps.currency!.reporting, target);
      deps.currency!.reporting = target;
      return listCurrencies(deps.db, target);
    },
  );
};

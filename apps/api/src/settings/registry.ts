import type { FastifyBaseLogger } from "fastify";
import type { AppDeps } from "../app.js";
import { MpesaClient } from "../providers/mpesa/client.js";
import { MpesaGateway } from "../providers/mpesa/gateway.js";
import { PaypalService } from "../providers/paypal/service.js";
import { createCertificateFetcher } from "../providers/paypal/signature.js";
import { StripeService } from "../providers/stripe/service.js";
import type { ProviderName } from "./providers.js";
import type { SettingsService } from "./service.js";

export async function loadProvider(
  deps: AppDeps,
  service: SettingsService,
  provider: ProviderName,
  log: FastifyBaseLogger,
): Promise<void> {
  if (provider === "stripe") {
    const config = (await service.effective("stripe"))?.settings;
    deps.stripe = config ? new StripeService(config.secretKey, config.webhookSecret, config.publishableKey) : undefined;
    return;
  }
  if (provider === "paypal") {
    const config = (await service.effective("paypal"))?.settings;
    deps.paypal = config
      ? {
          service: new PaypalService(config.clientId, config.clientSecret, config.environment),
          fetchCertificate: createCertificateFetcher(),
          webhookId: config.webhookId,
          clientId: config.clientId,
          environment: config.environment,
        }
      : undefined;
    return;
  }
  const config = (await service.effective("mpesa"))?.settings;
  deps.mpesa = config
    ? new MpesaGateway(
        deps.db,
        new MpesaClient({
          environment: config.environment,
          consumerKey: config.consumerKey,
          consumerSecret: config.consumerSecret,
          shortcode: config.shortcode,
          passkey: config.passkey,
          transactionType: config.transactionType,
          partyB: config.partyB,
          callbackBaseUrl: deps.env.PUBLIC_BASE_URL,
          initiatorName: config.initiatorName,
          initiatorPassword: config.initiatorPassword,
          certificate: config.certificate,
          certPath: deps.env.MPESA_CERT_PATH,
        }),
        { token: config.callbackToken, allowedIps: config.allowedIps },
        () => deps.currency!.reporting,
        log,
      )
    : undefined;
}

export async function loadAllProviders(deps: AppDeps, service: SettingsService, log: FastifyBaseLogger): Promise<void> {
  for (const provider of ["stripe", "paypal", "mpesa"] as const) {
    try {
      await loadProvider(deps, service, provider, log);
    } catch (error) {
      log.error({ err: error, provider }, "Could not load provider settings");
    }
  }
}

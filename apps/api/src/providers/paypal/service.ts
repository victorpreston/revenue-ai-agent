import type { Plan } from "../../ledger/plans.js";
import { currencyExponent, fromMinor } from "../../lib/money.js";
import { requestJson } from "../http.js";

const BASE_URLS = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
} as const;

export interface PaypalMoney {
  value: string;
  currency_code: string;
}

export interface PaypalPlanDetails {
  id: string;
  name?: string;
  status?: string;
  billing_cycles?: {
    tenure_type: "REGULAR" | "TRIAL";
    frequency: { interval_unit: "DAY" | "WEEK" | "MONTH" | "YEAR"; interval_count: number };
    pricing_scheme?: { fixed_price?: PaypalMoney };
  }[];
}

export interface PaypalOrder {
  id: string;
  status: string;
  purchase_units?: {
    custom_id?: string;
    payments?: { captures?: { id: string; status: string; amount: PaypalMoney }[] };
  }[];
}

export class PaypalService {
  private readonly baseUrl: string;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    environment: keyof typeof BASE_URLS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = BASE_URLS[environment];
  }

  async verifyCredentials(): Promise<void> {
    this.token = null;
    await this.accessToken();
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
    const body = await requestJson<{ access_token: string; expires_in: number }>(this.fetchImpl, `${this.baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
      retries: 2,
    });
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    options: { body?: unknown; requestId?: string; retries?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken()}`,
      "Content-Type": "application/json",
    };
    if (options.requestId) headers["PayPal-Request-Id"] = options.requestId;
    return requestJson<T>(this.fetchImpl, `${this.baseUrl}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      retries: options.retries ?? (method === "GET" || options.requestId ? 2 : 0),
    });
  }

  createOrder(input: { amountMinor: number; currency: string; customerId: string; description: string; requestId: string }) {
    return this.call<PaypalOrder>("POST", "/v2/checkout/orders", {
      requestId: input.requestId,
      body: {
        intent: "CAPTURE",
        purchase_units: [
          {
            custom_id: input.customerId,
            description: input.description.slice(0, 127),
            amount: {
              currency_code: input.currency.toUpperCase(),
              value: fromMinor(input.amountMinor, input.currency).toFixed(currencyExponent(input.currency)),
            },
          },
        ],
      },
    });
  }

  captureOrder(orderId: string) {
    return this.call<PaypalOrder>("POST", `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      requestId: `capture-${orderId}`,
    });
  }

  getPlan(planId: string) {
    return this.call<PaypalPlanDetails>("GET", `/v1/billing/plans/${encodeURIComponent(planId)}`);
  }

  async syncPlan(plan: Plan): Promise<string> {
    if (plan.paypalPlanId) return plan.paypalPlanId;
    const product = await this.call<{ id: string }>("POST", "/v1/catalogs/products", {
      requestId: `product-${plan.id}`,
      body: { name: plan.name, type: "SERVICE", category: "SOFTWARE" },
    });
    const created = await this.call<{ id: string }>("POST", "/v1/billing/plans", {
      requestId: `plan-${plan.id}`,
      body: {
        product_id: product.id,
        name: plan.name,
        status: "ACTIVE",
        billing_cycles: [
          {
            tenure_type: "REGULAR",
            sequence: 1,
            total_cycles: 0,
            frequency: { interval_unit: plan.interval.toUpperCase(), interval_count: plan.intervalCount },
            pricing_scheme: {
              fixed_price: {
                currency_code: plan.currency,
                value: fromMinor(plan.amountMinor, plan.currency).toFixed(currencyExponent(plan.currency)),
              },
            },
          },
        ],
        payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 3 },
      },
    });
    return created.id;
  }
}

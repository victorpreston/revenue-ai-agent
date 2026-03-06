import Stripe from "stripe";
import type { Plan } from "../../ledger/plans.js";
import { ONE_TIME_METADATA_KEY, type StripeContactLookup } from "./events.js";

export class StripeService {
  readonly client: Stripe;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string,
    readonly publishableKey: string,
    httpClient?: Stripe.HttpClient,
  ) {
    this.client = new Stripe(secretKey, {
      maxNetworkRetries: 2,
      timeout: 20_000,
      appInfo: { name: "revagent" },
      ...(httpClient ? { httpClient } : {}),
    });
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined): Stripe.Event {
    if (!signature) throw new Error("Missing Stripe-Signature header");
    return this.client.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }

  async verifyCredentials(): Promise<{ livemode: boolean }> {
    const balance = await this.client.balance.retrieve();
    return { livemode: balance.livemode };
  }

  readonly lookupCustomer: StripeContactLookup = async (customerId) => {
    const customer = await this.client.customers.retrieve(customerId);
    if (customer.deleted) return null;
    return { name: customer.name, email: customer.email, phone: customer.phone };
  };

  async findOrCreateCustomer(input: { email: string; name: string; customerId: string }): Promise<string> {
    const existing = await this.client.customers.search({
      query: `metadata['revagent_customer_id']:'${input.customerId}'`,
      limit: 1,
    });
    if (existing.data[0]) return existing.data[0].id;
    const created = await this.client.customers.create(
      { email: input.email, name: input.name, metadata: { revagent_customer_id: input.customerId } },
      { idempotencyKey: `customer-${input.customerId}` },
    );
    return created.id;
  }

  async startSubscription(input: {
    stripeCustomerId: string;
    plan: Plan;
    idempotencyKey: string;
  }): Promise<{ subscriptionId: string; clientSecret: string }> {
    if (!input.plan.stripePriceId) throw new Error(`Plan ${input.plan.id} has no Stripe price. Run npm run plans:sync.`);
    const subscription = await this.client.subscriptions.create(
      {
        customer: input.stripeCustomerId,
        items: [{ price: input.plan.stripePriceId }],
        payment_behavior: "default_incomplete",
        payment_settings: { save_default_payment_method: "on_subscription", payment_method_types: ["card"] },
        expand: ["latest_invoice.confirmation_secret"],
        metadata: { tier: input.plan.tier, revagent_plan_id: input.plan.id },
      },
      { idempotencyKey: input.idempotencyKey },
    );
    const invoice = subscription.latest_invoice as Stripe.Invoice | null;
    const clientSecret = invoice?.confirmation_secret?.client_secret;
    if (!clientSecret) throw new Error(`Stripe did not return a confirmation secret for ${subscription.id}`);
    return { subscriptionId: subscription.id, clientSecret };
  }

  async createOneTimePayment(input: {
    amountMinor: number;
    currency: string;
    customerId: string;
    email: string;
    description: string;
    idempotencyKey: string;
  }): Promise<{ paymentIntentId: string; clientSecret: string }> {
    const intent = await this.client.paymentIntents.create(
      {
        amount: input.amountMinor,
        currency: input.currency.toLowerCase(),
        allowed_payment_method_types: ["card"],
        receipt_email: input.email,
        description: input.description,
        metadata: { [ONE_TIME_METADATA_KEY]: "one_time", revagent_customer_id: input.customerId },
      },
      { idempotencyKey: input.idempotencyKey },
    );
    if (!intent.client_secret) throw new Error(`Stripe did not return a client secret for ${intent.id}`);
    return { paymentIntentId: intent.id, clientSecret: intent.client_secret };
  }

  async retryInvoice(invoiceId: string, idempotencyKey: string): Promise<{ status: string | null; paid: boolean }> {
    const invoice = await this.client.invoices.pay(invoiceId, {}, { idempotencyKey });
    return { status: invoice.status, paid: invoice.status === "paid" };
  }

  async syncPlan(plan: Plan): Promise<string> {
    if (plan.stripePriceId) return plan.stripePriceId;
    const product = await this.client.products.create(
      { name: plan.name, metadata: { revagent_plan_id: plan.id, tier: plan.tier } },
      { idempotencyKey: `product-${plan.id}` },
    );
    const price = await this.client.prices.create(
      {
        product: product.id,
        unit_amount: plan.amountMinor,
        currency: plan.currency.toLowerCase(),
        recurring: { interval: plan.interval, interval_count: plan.intervalCount },
        nickname: plan.tier,
        metadata: { revagent_plan_id: plan.id },
      },
      { idempotencyKey: `price-${plan.id}` },
    );
    return price.id;
  }
}

import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const providerEnum = pgEnum("provider", ["stripe", "paypal", "mpesa"]);
export const billingIntervalEnum = pgEnum("billing_interval", ["day", "week", "month", "year"]);
export const subscriptionStatusEnum = pgEnum("subscription_status", [
  "incomplete",
  "trialing",
  "active",
  "past_due",
  "paused",
  "canceled",
]);
export const mrrMovementEnum = pgEnum("mrr_movement", ["new", "expansion", "contraction", "churn", "reactivation"]);
export const paymentKindEnum = pgEnum("payment_kind", ["charge", "refund", "dispute"]);
export const paymentStatusEnum = pgEnum("payment_status", ["pending", "succeeded", "failed", "canceled"]);
export const paymentMethodEnum = pgEnum("payment_method", ["card", "mpesa", "paypal", "bank", "other"]);
export const webhookStatusEnum = pgEnum("webhook_status", ["received", "processed", "failed", "ignored"]);
export const mpesaRequestStatusEnum = pgEnum("mpesa_request_status", [
  "pending",
  "succeeded",
  "failed",
  "canceled",
  "timeout",
]);
export const approvalStatusEnum = pgEnum("approval_status", ["pending", "rejected", "executed", "failed"]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const customers = pgTable(
  "customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("customers_email_key").on(sql`lower(${table.email})`),
    uniqueIndex("customers_phone_key").on(table.phone),
  ],
);

export const providerCustomers = pgTable(
  "provider_customers",
  {
    provider: providerEnum("provider").notNull(),
    externalId: text("external_id").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.provider, table.externalId] }), index().on(table.customerId)],
);

export const plans = pgTable("plans", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tier: text("tier").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull(),
  interval: billingIntervalEnum("interval").notNull(),
  intervalCount: integer("interval_count").notNull().default(1),
  stripePriceId: text("stripe_price_id").unique(),
  paypalPlanId: text("paypal_plan_id").unique(),
  active: boolean("active").notNull().default(true),
  ...timestamps,
});

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "restrict" }),
    planId: text("plan_id").references(() => plans.id),
    provider: providerEnum("provider").notNull(),
    externalId: text("external_id"),
    status: subscriptionStatusEnum("status").notNull(),
    tier: text("tier").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    interval: billingIntervalEnum("interval").notNull(),
    intervalCount: integer("interval_count").notNull().default(1),
    mrrMinor: bigint("mrr_minor", { mode: "number" }).notNull().default(0),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    everCounted: boolean("ever_counted").notNull().default(false),
    providerUpdatedAt: timestamp("provider_updated_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("subscriptions_provider_external_key").on(table.provider, table.externalId),
    index().on(table.customerId),
    index().on(table.status),
  ],
);

export const subscriptionEvents = pgTable(
  "subscription_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => subscriptions.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    type: mrrMovementEnum("type").notNull(),
    tier: text("tier").notNull(),
    mrrDeltaMinor: bigint("mrr_delta_minor", { mode: "number" }).notNull(),
    nativeDeltaMinor: bigint("native_delta_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    subscriberDelta: integer("subscriber_delta").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.occurredAt), index().on(table.subscriptionId)],
);

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: providerEnum("provider").notNull(),
    externalId: text("external_id").notNull(),
    kind: paymentKindEnum("kind").notNull().default("charge"),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    subscriptionId: uuid("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    amountReportingMinor: bigint("amount_reporting_minor", { mode: "number" }).notNull(),
    status: paymentStatusEnum("status").notNull(),
    method: paymentMethodEnum("method").notNull(),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("payments_provider_external_kind_key").on(table.provider, table.externalId, table.kind),
    index().on(table.occurredAt),
    index().on(table.customerId),
    index().on(table.status),
  ],
);

export const fxRates = pgTable("fx_rates", {
  currency: text("currency").primaryKey(),
  rateToReporting: numeric("rate_to_reporting", { precision: 24, scale: 12 }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    provider: providerEnum("provider").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    status: webhookStatusEnum("status").notNull().default("received"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    payload: jsonb("payload").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("webhook_events_provider_event_key").on(table.provider, table.eventId)],
);

export const mpesaRequests = pgTable(
  "mpesa_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    checkoutRequestId: text("checkout_request_id").notNull().unique(),
    merchantRequestId: text("merchant_request_id").notNull(),
    phone: text("phone").notNull(),
    amount: integer("amount").notNull(),
    accountReference: text("account_reference").notNull(),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    subscriptionId: uuid("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
    purpose: text("purpose").notNull(),
    status: mpesaRequestStatusEnum("status").notNull().default("pending"),
    resultCode: text("result_code"),
    resultDesc: text("result_desc"),
    receiptNumber: text("receipt_number"),
    paymentId: uuid("payment_id").references(() => payments.id, { onDelete: "set null" }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index().on(table.status), index().on(table.subscriptionId)],
);

export const chatSessions = pgTable("chat_sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  ...timestamps,
});

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.sessionId, table.id)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    status: approvalStatusEnum("status").notNull().default("pending"),
    actions: jsonb("actions").$type<unknown[]>().notNull(),
    result: jsonb("result").$type<unknown>(),
    rejectionReason: text("rejection_reason"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.sessionId, table.status)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    subject: text("subject"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.createdAt)],
);

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

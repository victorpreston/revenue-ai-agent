import type { plans } from "../db/schema.js";

export const PLAN_CATALOG: (typeof plans.$inferInsert)[] = [
  { id: "starter-usd-monthly", name: "Starter", tier: "Starter", amountMinor: 4_900, currency: "USD", interval: "month" },
  { id: "growth-usd-monthly", name: "Growth", tier: "Growth", amountMinor: 14_900, currency: "USD", interval: "month" },
  { id: "enterprise-usd-monthly", name: "Enterprise", tier: "Enterprise", amountMinor: 89_900, currency: "USD", interval: "month" },
  { id: "growth-usd-yearly", name: "Growth (annual)", tier: "Growth", amountMinor: 149_000, currency: "USD", interval: "year" },
  { id: "starter-kes-monthly", name: "Starter (KES)", tier: "Starter", amountMinor: 650_000, currency: "KES", interval: "month" },
  { id: "growth-kes-monthly", name: "Growth (KES)", tier: "Growth", amountMinor: 1_950_000, currency: "KES", interval: "month" },
];

export const DEMO_FX_RATES: Record<string, number> = { KES: 0.0077 };

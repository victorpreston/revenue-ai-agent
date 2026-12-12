import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { plans } from "../db/schema.js";

export type Plan = typeof plans.$inferSelect;

export async function findPlan(db: DbOrTx, id: string): Promise<Plan | undefined> {
  const [plan] = await db.select().from(plans).where(eq(plans.id, id)).limit(1);
  return plan;
}

export async function findPlanByStripePrice(db: DbOrTx, priceId: string): Promise<Plan | undefined> {
  const [plan] = await db.select().from(plans).where(eq(plans.stripePriceId, priceId)).limit(1);
  return plan;
}

export async function findPlanByPaypalPlan(db: DbOrTx, paypalPlanId: string): Promise<Plan | undefined> {
  const [plan] = await db.select().from(plans).where(eq(plans.paypalPlanId, paypalPlanId)).limit(1);
  return plan;
}

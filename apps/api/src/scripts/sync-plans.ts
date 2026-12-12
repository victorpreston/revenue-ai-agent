import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { connectDatabase } from "../db/client.js";
import { plans } from "../db/schema.js";
import { PaypalService } from "../providers/paypal/service.js";
import { StripeService } from "../providers/stripe/service.js";
import { seedCatalog } from "../seed/demo.js";

const env = loadEnv();
const { db, close } = connectDatabase(env.DATABASE_URL);
try {
  await seedCatalog(db);
  const stripe =
    env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.STRIPE_PUBLISHABLE_KEY
      ? new StripeService(env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET, env.STRIPE_PUBLISHABLE_KEY)
      : null;
  const paypal =
    env.PAYPAL_CLIENT_ID && env.PAYPAL_CLIENT_SECRET
      ? new PaypalService(env.PAYPAL_CLIENT_ID, env.PAYPAL_CLIENT_SECRET, env.PAYPAL_ENVIRONMENT)
      : null;

  for (const plan of await db.select().from(plans).where(eq(plans.active, true))) {
    const updates: Partial<typeof plans.$inferInsert> = {};
    if (stripe && plan.currency !== "KES") updates.stripePriceId = await stripe.syncPlan(plan);
    if (paypal && plan.currency !== "KES") updates.paypalPlanId = await paypal.syncPlan(plan);
    if (Object.keys(updates).length) await db.update(plans).set(updates).where(eq(plans.id, plan.id));
    console.log(`${plan.id}: stripe=${updates.stripePriceId ?? plan.stripePriceId ?? "-"} paypal=${updates.paypalPlanId ?? plan.paypalPlanId ?? "-"}`);
  }
} finally {
  await close();
}

import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { customers, providerCustomers } from "../db/schema.js";

export type Provider = "stripe" | "paypal" | "mpesa";

export interface CustomerIdentity {
  provider: Provider;
  externalId?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export async function resolveCustomer(db: DbOrTx, identity: CustomerIdentity): Promise<string> {
  const email = clean(identity.email)?.toLowerCase() ?? null;
  const phone = clean(identity.phone);
  const name = clean(identity.name) ?? email ?? phone ?? "Unknown customer";
  const externalId = clean(identity.externalId);

  if (externalId) {
    const [linked] = await db
      .select({ customerId: providerCustomers.customerId })
      .from(providerCustomers)
      .where(and(eq(providerCustomers.provider, identity.provider), eq(providerCustomers.externalId, externalId)))
      .limit(1);
    if (linked) {
      await fillMissingContact(db, linked.customerId, { email, phone });
      return linked.customerId;
    }
  }

  let customerId: string | undefined;
  if (email) {
    const [match] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(sql`lower(${customers.email}) = ${email}`)
      .limit(1);
    customerId = match?.id;
  }
  if (!customerId && phone) {
    const [match] = await db.select({ id: customers.id }).from(customers).where(eq(customers.phone, phone)).limit(1);
    customerId = match?.id;
  }

  if (customerId) {
    await fillMissingContact(db, customerId, { email, phone });
  } else {
    const [created] = await db.insert(customers).values({ name, email, phone }).returning({ id: customers.id });
    customerId = created!.id;
  }

  if (externalId) {
    await db
      .insert(providerCustomers)
      .values({ provider: identity.provider, externalId, customerId })
      .onConflictDoNothing();
  }
  return customerId;
}

async function fillMissingContact(
  db: DbOrTx,
  customerId: string,
  contact: { email: string | null; phone: string | null },
): Promise<void> {
  if (contact.email) {
    await db
      .update(customers)
      .set({ email: contact.email })
      .where(
        and(
          eq(customers.id, customerId),
          sql`${customers.email} is null`,
          sql`not exists (select 1 from ${customers} c where lower(c.email) = ${contact.email})`,
        ),
      );
  }
  if (contact.phone) {
    await db
      .update(customers)
      .set({ phone: contact.phone })
      .where(
        and(
          eq(customers.id, customerId),
          sql`${customers.phone} is null`,
          sql`not exists (select 1 from ${customers} c where c.phone = ${contact.phone})`,
        ),
      );
  }
}

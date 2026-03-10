import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import {
  providerSchemas,
  providerSettingsFromEnv,
  SECRET_FIELDS,
  type ProviderName,
  type ProviderSettings,
} from "./providers.js";
import type { SecretBox } from "./secret-box.js";

export class SettingsError extends Error {}

const providerKey = (provider: ProviderName) => `provider:${provider}`;
const REPORTING_KEY = "reporting_currency";

type Stored = { fields: Record<string, unknown>; sealed: Record<string, string> };

export class SettingsService {
  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly box: SecretBox | null,
  ) {}

  get encryptionReady(): boolean {
    return this.box !== null;
  }

  private async read(key: string): Promise<Record<string, unknown> | null> {
    const [row] = await this.db.select().from(settings).where(eq(settings.key, key)).limit(1);
    return row?.value ?? null;
  }

  private async write(key: string, value: Record<string, unknown>): Promise<void> {
    await this.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  }

  async stored<K extends ProviderName>(provider: K): Promise<ProviderSettings[K] | null> {
    const value = (await this.read(providerKey(provider))) as Stored | null;
    if (!value) return null;
    if (!this.box) throw new SettingsError("Saved provider keys cannot be read without SETTINGS_ENCRYPTION_KEY");
    const secrets = Object.fromEntries(
      Object.entries(value.sealed).map(([field, sealed]) => [field, this.box!.open(sealed, `${provider}.${field}`)]),
    );
    return providerSchemas[provider].parse({ ...value.fields, ...secrets }) as ProviderSettings[K];
  }

  async effective<K extends ProviderName>(
    provider: K,
  ): Promise<{ settings: ProviderSettings[K]; source: "settings" | "env" } | null> {
    const fromDb = await this.stored(provider);
    if (fromDb) return { settings: fromDb, source: "settings" };
    const fromEnv = providerSettingsFromEnv(provider, this.env);
    return fromEnv ? { settings: fromEnv, source: "env" } : null;
  }

  async save<K extends ProviderName>(provider: K, input: Record<string, unknown>): Promise<ProviderSettings[K]> {
    if (!this.box) {
      throw new SettingsError("Set SETTINGS_ENCRYPTION_KEY on the API server before saving provider keys");
    }
    const current = ((await this.effective(provider))?.settings ?? {}) as Record<string, unknown>;
    const changes = Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== ""),
    );
    const merged: Record<string, unknown> = { ...current, ...changes };
    if (provider === "mpesa" && !merged.callbackToken) merged.callbackToken = randomBytes(18).toString("hex");

    const parsed = providerSchemas[provider].safeParse(merged);
    if (!parsed.success) {
      throw new SettingsError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
    }
    const data = parsed.data as Record<string, unknown>;
    const secretFields = SECRET_FIELDS[provider] as readonly string[];
    const fields: Record<string, unknown> = {};
    const sealed: Record<string, string> = {};
    for (const [field, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (secretFields.includes(field)) sealed[field] = this.box.seal(String(value), `${provider}.${field}`);
      else fields[field] = value;
    }
    await this.write(providerKey(provider), { fields, sealed });
    return parsed.data as ProviderSettings[K];
  }

  async remove(provider: ProviderName): Promise<void> {
    await this.db.delete(settings).where(eq(settings.key, providerKey(provider)));
  }

  async reportingCurrency(): Promise<string> {
    const value = await this.read(REPORTING_KEY);
    return typeof value?.currency === "string" ? value.currency : this.env.REPORTING_CURRENCY;
  }

  async storeReportingCurrency(db: Pick<Db, "insert">, currency: string): Promise<void> {
    await db
      .insert(settings)
      .values({ key: REPORTING_KEY, value: { currency } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { currency }, updatedAt: new Date() } });
  }
}

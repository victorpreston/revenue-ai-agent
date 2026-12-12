export interface FieldView {
  name: string;
  label: string;
  type: "text" | "secret" | "select" | "textarea" | "list";
  required: boolean;
  options?: string[];
  help?: string;
  value: string | null;
  masked: string | null;
}

export interface ProviderView {
  provider: "stripe" | "paypal" | "mpesa";
  connected: boolean;
  source: "settings" | "env" | null;
  error: string | null;
  fields: FieldView[];
  webhooks: { label: string; url: string; events: string[] }[];
}

export interface CurrencyView {
  currency: string;
  name: string;
  rateToReporting: number;
  reporting: boolean;
  inUse: number;
  updatedAt: string | null;
}

export interface CurrencySettings {
  reporting: string;
  currencies: CurrencyView[];
}

export interface SettingsView {
  encryptionReady: boolean;
  publicBaseUrl: string;
  providers: ProviderView[];
  currency: CurrencySettings;
}

export async function settingsRequest<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const response = await fetch(`/api/settings${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

export const CARD =
  "bg-white/65 backdrop-blur-sm dark:bg-white/6 border-[3px] border-white dark:border-white/10 shadow-sm rounded-2xl";

export const inputClass =
  "w-full rounded-lg border border-black/10 dark:border-white/10 bg-white/80 dark:bg-white/5 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-primary/30";

export const buttonClass =
  "inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors disabled:opacity-50";

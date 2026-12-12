"use client";

import { useState } from "react";
import { Check, Copy, PlugZap, Trash2 } from "lucide-react";
import { buttonClass, CARD, inputClass, settingsRequest, type ProviderView } from "./api";

const COPY: Record<ProviderView["provider"], { name: string; description: string; docs: string }> = {
  stripe: {
    name: "Stripe",
    description: "Card payments and card subscriptions. Card numbers are entered on Stripe's form and never reach your server.",
    docs: "https://dashboard.stripe.com/apikeys",
  },
  paypal: {
    name: "PayPal",
    description: "PayPal wallet subscriptions and one-off payments, including PayPal's card form.",
    docs: "https://developer.paypal.com/dashboard/applications",
  },
  mpesa: {
    name: "M-Pesa",
    description: "STK push (the PIN prompt on the customer's phone) and paybill payments through Safaricom Daraja.",
    docs: "https://developer.safaricom.co.ke",
  },
};

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-black/5 hover:text-foreground"
      aria-label="Copy"
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export default function ProviderCard({
  view,
  encryptionReady,
  onChange,
}: {
  view: ProviderView;
  encryptionReady: boolean;
  onChange: (view: ProviderView) => void;
}) {
  const copy = COPY[view.provider];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(view.fields.map((field) => [field.name, field.value ?? ""])),
  );
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (kind: "save" | "test" | "remove", action: () => Promise<void>) => {
    setBusy(kind);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run("save", async () => {
      const updated = await settingsRequest<ProviderView>(`/providers/${view.provider}`, { method: "PUT", body: values });
      onChange(updated);
      setValues(Object.fromEntries(updated.fields.map((field) => [field.name, field.value ?? ""])));
      setMessage({ ok: true, text: "Saved. RevAgent is using these keys now." });
    });

  const test = () =>
    run("test", async () => {
      const result = await settingsRequest<{ ok: boolean; message: string }>(`/providers/${view.provider}/test`, { method: "POST" });
      setMessage({ ok: result.ok, text: result.message });
    });

  const remove = () =>
    run("remove", async () => {
      if (!window.confirm(`Remove the saved ${copy.name} keys?`)) return;
      const updated = await settingsRequest<ProviderView>(`/providers/${view.provider}`, { method: "DELETE" });
      onChange(updated);
      setValues(Object.fromEntries(updated.fields.map((field) => [field.name, field.value ?? ""])));
      setMessage({ ok: true, text: "Keys removed." });
    });

  const status = view.connected
    ? { label: view.source === "env" ? "Connected (from .env)" : "Connected", className: "bg-emerald-500/10 text-emerald-600" }
    : { label: "Not connected", className: "bg-black/5 text-muted-foreground dark:bg-white/10" };

  return (
    <section className={`${CARD} p-5 flex flex-col gap-4`}>
      <header className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-foreground">{copy.name}</h3>
          <p className="mt-1 text-sm text-muted-foreground max-w-xl">{copy.description}</p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${status.className}`}>{status.label}</span>
      </header>

      {view.error && <p className="text-sm text-red-600">{view.error}</p>}

      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {view.fields.map((field) => (
          <label key={field.name} className={`flex flex-col gap-1 ${field.type === "textarea" ? "sm:col-span-2" : ""}`}>
            <span className="text-xs font-semibold text-foreground">
              {field.label}
              {field.required && <span className="text-red-500"> *</span>}
            </span>
            {field.type === "select" ? (
              <select
                className={inputClass}
                value={values[field.name] || field.options?.[0] || ""}
                onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
              >
                {field.options?.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            ) : field.type === "textarea" ? (
              <textarea
                className={`${inputClass} font-mono text-xs`}
                rows={3}
                placeholder="-----BEGIN CERTIFICATE-----"
                value={values[field.name] ?? ""}
                onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
              />
            ) : (
              <input
                className={inputClass}
                type={field.type === "secret" ? "password" : "text"}
                autoComplete="off"
                placeholder={field.masked ? `${field.masked} (saved, leave blank to keep)` : field.type === "list" ? "196.201.214.200, ..." : ""}
                value={values[field.name] ?? ""}
                onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
              />
            )}
            {field.help && <span className="text-xs text-muted-foreground">{field.help}</span>}
          </label>
        ))}

        <div className="sm:col-span-2 flex flex-wrap items-center gap-2 pt-1">
          <button type="submit" disabled={!encryptionReady || busy !== null} className={`${buttonClass} bg-primary text-primary-foreground hover:bg-primary/90`}>
            {busy === "save" ? "Saving..." : "Save"}
          </button>
          <button
            type="button"
            onClick={() => void test()}
            disabled={!view.connected || busy !== null}
            className={`${buttonClass} border border-black/10 dark:border-white/10 text-foreground hover:bg-black/5`}
          >
            <PlugZap size={14} />
            {busy === "test" ? "Testing..." : "Test connection"}
          </button>
          {view.source === "settings" && (
            <button
              type="button"
              onClick={() => void remove()}
              disabled={busy !== null}
              className={`${buttonClass} text-red-600 hover:bg-red-500/10`}
            >
              <Trash2 size={14} />
              Remove keys
            </button>
          )}
          <a href={copy.docs} target="_blank" rel="noreferrer" className="ml-auto text-xs text-primary hover:underline">
            Where do I find these?
          </a>
        </div>
      </form>

      {message && <p className={`text-sm ${message.ok ? "text-emerald-600" : "text-red-600"}`}>{message.text}</p>}

      {view.webhooks.length > 0 && (
        <div className="rounded-xl bg-black/[0.03] dark:bg-white/5 p-3 flex flex-col gap-2">
          <p className="text-xs font-semibold text-foreground">
            {view.provider === "mpesa" ? "Callback URLs" : `Add this webhook in your ${copy.name} dashboard`}
          </p>
          {view.webhooks.map((hook) => (
            <div key={hook.url} className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{hook.label}</span>
              <div className="flex items-center gap-1">
                <code className="flex-1 truncate rounded-md bg-white/70 dark:bg-black/30 px-2 py-1 text-xs">{hook.url}</code>
                <CopyButton text={hook.url} />
              </div>
              {hook.events.length > 0 && (
                <span className="text-xs text-muted-foreground">Events: {hook.events.join(", ")}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

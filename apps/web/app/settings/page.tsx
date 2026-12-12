"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import CurrencySettingsPanel from "@/components/settings/CurrencySettingsPanel";
import ProviderCard from "@/components/settings/ProviderCard";
import { settingsRequest, type SettingsView } from "@/components/settings/api";

const TABS = [
  { key: "payments", label: "Payment providers" },
  { key: "currencies", label: "Currencies" },
] as const;

function SettingsContent() {
  const router = useRouter();
  const tab = useSearchParams().get("tab") === "currencies" ? "currencies" : "payments";
  const [view, setView] = useState<SettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    settingsRequest<SettingsView>("")
      .then(setView)
      .catch((err: Error) => setError(err.message));
  }, []);

  return (
    <div className="flex flex-col gap-5 p-4 lg:p-6 max-w-5xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">Connect the ways your customers pay and choose how money is reported.</p>
      </div>

      <div role="tablist" className="flex gap-1 rounded-xl bg-black/5 dark:bg-white/5 p-1 w-fit">
        {TABS.map((item) => (
          <button
            key={item.key}
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => router.replace(item.key === "payments" ? "/settings" : "/settings?tab=currencies")}
            className={`rounded-lg px-3.5 py-1.5 text-sm font-semibold transition-colors ${
              tab === item.key ? "bg-white dark:bg-white/15 text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && <p className="text-sm text-red-600">Settings could not be loaded: {error}</p>}
      {!view && !error && <p className="text-sm text-muted-foreground">Loading...</p>}

      {view && tab === "payments" && (
        <div className="flex flex-col gap-4">
          {!view.encryptionReady && (
            <div className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-300">
              <ShieldAlert size={18} className="shrink-0 mt-0.5" />
              <p>
                Saving keys here is switched off until the API server has a <code>SETTINGS_ENCRYPTION_KEY</code>. Keys are stored
                encrypted with it. Generate one with <code>openssl rand -hex 32</code> and restart the API.
              </p>
            </div>
          )}
          {view.providers.map((provider) => (
            <ProviderCard
              key={provider.provider}
              view={provider}
              encryptionReady={view.encryptionReady}
              onChange={(updated) =>
                setView({ ...view, providers: view.providers.map((item) => (item.provider === updated.provider ? updated : item)) })
              }
            />
          ))}
        </div>
      )}

      {view && tab === "currencies" && (
        <CurrencySettingsPanel settings={view.currency} onChange={(currency) => setView({ ...view, currency })} />
      )}
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<p className="p-6 text-sm text-muted-foreground">Loading...</p>}>
      <SettingsContent />
    </Suspense>
  );
}

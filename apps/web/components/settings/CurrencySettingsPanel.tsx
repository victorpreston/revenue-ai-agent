"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { buttonClass, CARD, inputClass, settingsRequest, type CurrencySettings } from "./api";

const editableRate = (value: number) => String(Number(value.toPrecision(6)));

function formatRate(value: number): string {
  return value >= 1 ? value.toLocaleString("en-US", { maximumFractionDigits: 4 }) : value.toPrecision(4);
}

export default function CurrencySettingsPanel({
  settings,
  onChange,
}: {
  settings: CurrencySettings;
  onChange: (settings: CurrencySettings) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newCode, setNewCode] = useState("");
  const [newRate, setNewRate] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const reporting = settings.reporting;

  const act = async (action: () => Promise<CurrencySettings>, success: string) => {
    setBusy(true);
    setMessage(null);
    try {
      onChange(await action());
      setDrafts({});
      setMessage({ ok: true, text: success });
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const saveRate = (currency: string, raw: string) => {
    const rate = Number(raw);
    if (!(rate > 0)) {
      setMessage({ ok: false, text: "Enter a positive exchange rate" });
      return;
    }
    void act(
      () => settingsRequest<CurrencySettings>(`/currencies/${currency}`, { method: "PUT", body: { rateToReporting: rate } }),
      `${currency} saved`,
    );
  };

  const changeReporting = (currency: string) => {
    if (currency === reporting) return;
    const ok = window.confirm(
      `Report everything in ${currency}?\n\nAll MRR, payments and charts will be restated in ${currency} using today's exchange rates. You can switch back at any time.`,
    );
    if (!ok) return;
    void act(
      () => settingsRequest<CurrencySettings>("/reporting-currency", { method: "PUT", body: { currency } }),
      `Reports now use ${currency}`,
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <section className={`${CARD} p-5 flex flex-col gap-3`}>
        <div>
          <h3 className="text-base font-bold text-foreground">Reporting currency</h3>
          <p className="mt-1 text-sm text-muted-foreground max-w-2xl">
            Every amount on the dashboard, insights, forecasts and chat is shown in this currency. Payments in other currencies are
            converted with the rates below.
          </p>
        </div>
        <select
          className={`${inputClass} max-w-xs`}
          value={reporting}
          disabled={busy}
          onChange={(event) => changeReporting(event.target.value)}
        >
          {settings.currencies.map((item) => (
            <option key={item.currency} value={item.currency}>
              {item.currency} ({item.name})
            </option>
          ))}
        </select>
      </section>

      <section className={`${CARD} p-5 flex flex-col gap-3`}>
        <div>
          <h3 className="text-base font-bold text-foreground">Currencies you accept</h3>
          <p className="mt-1 text-sm text-muted-foreground max-w-2xl">
            Add each currency your plans are priced in and keep its rate current. RevAgent refuses to record a payment in a currency
            that has no rate, rather than guessing. M-Pesa always settles in KES.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-semibold">Currency</th>
                <th className="py-2 pr-3 font-semibold">Exchange rate</th>
                <th className="py-2 pr-3 font-semibold">Used by</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {settings.currencies.map((item) => (
                <tr key={item.currency} className="border-t border-black/5 dark:border-white/10">
                  <td className="py-3 pr-3">
                    <span className="font-semibold text-foreground">{item.currency}</span>
                    <span className="ml-2 text-muted-foreground">{item.name}</span>
                    {item.reporting && (
                      <span className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">Reporting</span>
                    )}
                  </td>
                  <td className="py-3 pr-3">
                    {item.reporting ? (
                      <span className="text-muted-foreground">Base currency</span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-muted-foreground whitespace-nowrap">1 {item.currency} =</span>
                        <input
                          className={`${inputClass} w-32`}
                          inputMode="decimal"
                          value={drafts[item.currency] ?? editableRate(item.rateToReporting)}
                          onChange={(event) => setDrafts({ ...drafts, [item.currency]: event.target.value })}
                        />
                        <span className="text-muted-foreground">{reporting}</span>
                        <span className="text-xs text-muted-foreground whitespace-nowrap">
                          (1 {reporting} = {formatRate(1 / item.rateToReporting)} {item.currency})
                        </span>
                        {drafts[item.currency] !== undefined && drafts[item.currency] !== editableRate(item.rateToReporting) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => saveRate(item.currency, drafts[item.currency]!)}
                            className={`${buttonClass} bg-primary text-primary-foreground py-1`}
                          >
                            Save
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="py-3 pr-3 text-muted-foreground">{item.inUse ? `${item.inUse.toLocaleString()} records` : "Not used yet"}</td>
                  <td className="py-3 text-right">
                    {!item.reporting && item.inUse === 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void act(() => settingsRequest<CurrencySettings>(`/currencies/${item.currency}`, { method: "DELETE" }), `${item.currency} removed`)
                        }
                        className="rounded-md p-1.5 text-muted-foreground hover:bg-red-500/10 hover:text-red-600"
                        aria-label={`Remove ${item.currency}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <form
          className="flex flex-wrap items-end gap-2 border-t border-black/5 dark:border-white/10 pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const code = newCode.trim().toUpperCase();
            if (!/^[A-Z]{3}$/.test(code)) {
              setMessage({ ok: false, text: "Use a three-letter currency code, for example EUR or UGX" });
              return;
            }
            const rate = Number(newRate);
            if (!(rate > 0)) {
              setMessage({ ok: false, text: "Enter a positive exchange rate" });
              return;
            }
            void act(
              () => settingsRequest<CurrencySettings>(`/currencies/${code}`, { method: "PUT", body: { rateToReporting: rate } }),
              `${code} added`,
            ).then(() => {
              setNewCode("");
              setNewRate("");
            });
          }}
        >
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-foreground">Add currency</span>
            <input className={`${inputClass} w-28 uppercase`} placeholder="EUR" maxLength={3} value={newCode} onChange={(event) => setNewCode(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-foreground">
              1 {newCode.trim().toUpperCase() || "unit"} = ? {reporting}
            </span>
            <input className={`${inputClass} w-36`} inputMode="decimal" placeholder="1.08" value={newRate} onChange={(event) => setNewRate(event.target.value)} />
          </label>
          <button type="submit" disabled={busy} className={`${buttonClass} bg-primary text-primary-foreground`}>
            <Plus size={14} />
            Add
          </button>
        </form>

        {message && <p className={`text-sm ${message.ok ? "text-emerald-600" : "text-red-600"}`}>{message.text}</p>}
      </section>
    </div>
  );
}

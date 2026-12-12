"use client";

import { useEffect, useMemo, useState } from "react";
import Logo from "@/components/Logo";
import CardCheckout from "@/components/pay/CardCheckout";
import MpesaCheckout from "@/components/pay/MpesaCheckout";
import PaypalCheckout from "@/components/pay/PaypalCheckout";
import { formatPlanPrice, type PublicPlan } from "@/components/pay/shared";

const METHOD_LABELS = { card: "Card", paypal: "PayPal", mpesa: "M-Pesa" } as const;
type Method = keyof typeof METHOD_LABELS;

const CARD = "bg-white/65 backdrop-blur-sm dark:bg-white/6 border-[3px] border-white dark:border-white/10 shadow-sm rounded-2xl";

export default function PayPage() {
  const [plans, setPlans] = useState<PublicPlan[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [planId, setPlanId] = useState<string | null>(null);
  const [method, setMethod] = useState<Method | null>(null);
  const [paidMessage, setPaidMessage] = useState<string | null>(null);
  const [keys, setKeys] = useState<{ stripePublishableKey: string | null; paypalClientId: string | null }>({
    stripePublishableKey: null,
    paypalClientId: null,
  });

  useEffect(() => {
    fetch("/api/public/plans")
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as { plans: PublicPlan[]; keys: typeof keys };
        setKeys(body.keys);
        const available = body.plans.filter((plan) => plan.methods.length > 0);
        setPlans(available);
        const requested = new URLSearchParams(window.location.search).get("plan");
        setPlanId(available.find((plan) => plan.id === requested)?.id ?? available[0]?.id ?? null);
      })
      .catch(() => setLoadError("Plans could not be loaded. Please try again shortly."));
  }, []);

  const plan = useMemo(() => plans?.find((item) => item.id === planId) ?? null, [plans, planId]);
  const activeMethod: Method | null = plan ? (method && plan.methods.includes(method) ? method : plan.methods[0] ?? null) : null;

  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "var(--bg-base)" }}>
      <div className={CARD} style={{ width: "100%", maxWidth: 460, padding: 24, display: "grid", gap: 18 }}>
        <div>
          <Logo height={26} />
          <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: "12px 0 0" }}>Choose your plan</h1>
        </div>

        {loadError && <p style={{ color: "var(--danger)" }}>{loadError}</p>}
        {!plans && !loadError && <p style={{ color: "var(--text-muted)" }}>Loading plans...</p>}
        {plans && plans.length === 0 && <p style={{ color: "var(--text-muted)" }}>No plans are available right now.</p>}

        {paidMessage ? (
          <p style={{ color: "var(--success)", fontWeight: 600 }}>{paidMessage}</p>
        ) : (
          plans &&
          plan && (
            <>
              <div style={{ display: "grid", gap: 8 }}>
                {plans.map((item) => (
                  <label
                    key={item.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "10px 12px",
                      borderRadius: 10,
                      cursor: "pointer",
                      border: `1px solid ${item.id === plan.id ? "var(--primary)" : "var(--border)"}`,
                    }}
                  >
                    <span style={{ display: "flex", gap: 10, alignItems: "center", color: "var(--text-primary)", fontSize: 14 }}>
                      <input type="radio" name="plan" checked={item.id === plan.id} onChange={() => setPlanId(item.id)} />
                      {item.name}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 13, color: "var(--text-secondary)" }}>{formatPlanPrice(item)}</span>
                  </label>
                ))}
              </div>

              <div role="tablist" style={{ display: "flex", gap: 6 }}>
                {plan.methods.map((item) => (
                  <button
                    key={item}
                    role="tab"
                    aria-selected={item === activeMethod}
                    onClick={() => setMethod(item)}
                    style={{
                      flex: 1,
                      padding: "8px 10px",
                      borderRadius: 10,
                      cursor: "pointer",
                      fontSize: 13,
                      fontWeight: 600,
                      border: `1px solid ${item === activeMethod ? "var(--primary)" : "var(--border)"}`,
                      background: item === activeMethod ? "var(--primary)" : "transparent",
                      color: item === activeMethod ? "#fff" : "var(--text-secondary)",
                    }}
                  >
                    {METHOD_LABELS[item]}
                  </button>
                ))}
              </div>

              {activeMethod === "card" && <CardCheckout key={plan.id} plan={plan} publishableKey={keys.stripePublishableKey} />}
              {activeMethod === "paypal" && <PaypalCheckout key={plan.id} plan={plan} clientId={keys.paypalClientId} onPaid={setPaidMessage} />}
              {activeMethod === "mpesa" && <MpesaCheckout key={plan.id} plan={plan} />}
            </>
          )
        )}
      </div>
    </main>
  );
}

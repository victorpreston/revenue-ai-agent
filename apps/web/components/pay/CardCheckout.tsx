"use client";

import { useMemo, useState } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { buttonStyle, fieldStyle, postJson, type PublicPlan } from "./shared";

function ConfirmCard({ onError }: { onError: (message: string) => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);

  const confirm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!stripe || !elements) return;
    setSubmitting(true);
    const { error } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: `${window.location.origin}/pay/complete` },
    });
    if (error) onError(error.message ?? "The card could not be charged");
    setSubmitting(false);
  };

  return (
    <form onSubmit={confirm} style={{ display: "grid", gap: 14 }}>
      <PaymentElement />
      <button type="submit" disabled={!stripe || submitting} style={{ ...buttonStyle, opacity: submitting ? 0.6 : 1 }}>
        {submitting ? "Confirming..." : "Pay and subscribe"}
      </button>
    </form>
  );
}

export default function CardCheckout({ plan, publishableKey }: { plan: PublicPlan; publishableKey: string | null }) {
  const stripePromise = useMemo(() => (publishableKey ? loadStripe(publishableKey) : null), [publishableKey]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  if (!stripePromise) return <p style={{ color: "var(--danger)" }}>Card payments are not configured.</p>;

  const start = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const result = await postJson<{ clientSecret: string }>("/api/public/checkout/stripe", {
        planId: plan.id,
        name,
        email,
        idempotencyKey: crypto.randomUUID(),
      });
      setClientSecret(result.clientSecret);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: "grid", gap: 14 }}>
      {!clientSecret ? (
        <form onSubmit={start} style={{ display: "grid", gap: 12 }}>
          <input required placeholder="Company or full name" value={name} onChange={(e) => setName(e.target.value)} style={fieldStyle} />
          <input required type="email" placeholder="Billing email" value={email} onChange={(e) => setEmail(e.target.value)} style={fieldStyle} />
          <button type="submit" disabled={loading} style={{ ...buttonStyle, opacity: loading ? 0.6 : 1 }}>
            {loading ? "Preparing..." : "Continue to card details"}
          </button>
        </form>
      ) : (
        <Elements stripe={stripePromise} options={{ clientSecret }}>
          <ConfirmCard onError={setError} />
        </Elements>
      )}
      {error && <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }}>{error}</p>}
      <p style={{ color: "var(--text-muted)", fontSize: 12, margin: 0 }}>
        Card details go straight to Stripe and never reach our servers.
      </p>
    </div>
  );
}

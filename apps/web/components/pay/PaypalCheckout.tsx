"use client";

import { useState } from "react";
import {
  PayPalButtons,
  PayPalCardFieldsForm,
  PayPalCardFieldsProvider,
  PayPalScriptProvider,
  usePayPalCardFields,
} from "@paypal/react-paypal-js";
import { buttonStyle, fieldStyle, postJson, type PublicPlan } from "./shared";

function SubmitCardFields() {
  const { cardFieldsForm } = usePayPalCardFields();
  const [submitting, setSubmitting] = useState(false);
  return (
    <button
      type="button"
      disabled={!cardFieldsForm || submitting}
      style={{ ...buttonStyle, opacity: submitting ? 0.6 : 1 }}
      onClick={async () => {
        if (!cardFieldsForm) return;
        const state = await cardFieldsForm.getState();
        if (!state.isFormValid) return;
        setSubmitting(true);
        try {
          await cardFieldsForm.submit();
        } finally {
          setSubmitting(false);
        }
      }}
    >
      {submitting ? "Paying..." : "Pay with card"}
    </button>
  );
}

export default function PaypalCheckout({
  plan,
  clientId,
  onPaid,
}: {
  plan: PublicPlan;
  clientId: string | null;
  onPaid: (message: string) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (!clientId) return <p style={{ color: "var(--danger)" }}>PayPal is not configured.</p>;

  const createOrder = async () => {
    setError(null);
    const { orderId } = await postJson<{ orderId: string }>("/api/public/checkout/paypal/orders", {
      planId: plan.id,
      name: name || "PayPal customer",
      email: email || "unknown@example.com",
      idempotencyKey: crypto.randomUUID(),
    });
    return orderId;
  };

  const captureOrder = async (orderId: string) => {
    const result = await postJson<{ captureStatus: string | null }>(
      `/api/public/checkout/paypal/orders/${encodeURIComponent(orderId)}/capture`,
    );
    if (result.captureStatus === "COMPLETED") onPaid("Payment received. A receipt is on its way from PayPal.");
    else setError(`PayPal reported the payment as ${result.captureStatus ?? "incomplete"}`);
  };

  const subscription = Boolean(plan.paypalPlanId);

  return (
    <PayPalScriptProvider
      options={{
        clientId,
        currency: plan.currency,
        components: subscription ? "buttons" : "buttons,card-fields",
        ...(subscription ? { vault: true, intent: "subscription" } : { intent: "capture" }),
      }}
    >
      <div style={{ display: "grid", gap: 14 }}>
        {subscription ? (
          <PayPalButtons
            style={{ layout: "vertical", label: "subscribe" }}
            createSubscription={(_data, actions) => actions.subscription.create({ plan_id: plan.paypalPlanId! })}
            onApprove={async () => onPaid("Subscription started. PayPal will confirm it by email.")}
            onError={() => setError("PayPal could not start the subscription")}
          />
        ) : (
          <>
            <input placeholder="Company or full name" value={name} onChange={(e) => setName(e.target.value)} style={fieldStyle} />
            <input type="email" placeholder="Billing email" value={email} onChange={(e) => setEmail(e.target.value)} style={fieldStyle} />
            <PayPalButtons
              style={{ layout: "vertical" }}
              fundingSource="paypal"
              createOrder={createOrder}
              onApprove={(data) => captureOrder(data.orderID)}
              onError={() => setError("PayPal could not complete the payment")}
            />
            <PayPalCardFieldsProvider
              createOrder={createOrder}
              onApprove={(data) => captureOrder(data.orderID)}
              onError={() => setError("The card could not be charged")}
            >
              <PayPalCardFieldsForm />
              <SubmitCardFields />
            </PayPalCardFieldsProvider>
          </>
        )}
        {error && <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }}>{error}</p>}
      </div>
    </PayPalScriptProvider>
  );
}

"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

const MESSAGES: Record<string, string> = {
  succeeded: "Payment received. Your subscription is active and a receipt is on its way.",
  processing: "Your payment is processing. We will email you when it completes.",
  requires_payment_method: "The payment did not go through. Please go back and try another card.",
};

function Status() {
  const status = useSearchParams().get("redirect_status");
  return (
    <>
      <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: 0 }}>
        {status === "succeeded" ? "Thank you" : "Payment status"}
      </h1>
      <p style={{ color: "var(--text-secondary)", margin: 0 }}>
        {(status && MESSAGES[status]) ?? "We could not confirm the payment yet."}
      </p>
    </>
  );
}

export default function PayComplete() {
  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "var(--bg-base)" }}>
      <div style={{ maxWidth: 420, textAlign: "center", display: "grid", gap: 12 }}>
        <Suspense fallback={<p style={{ color: "var(--text-muted)", margin: 0 }}>Checking...</p>}>
          <Status />
        </Suspense>
        <a href="/pay" style={{ color: "var(--primary)", fontSize: 14 }}>
          Back to plans
        </a>
      </div>
    </main>
  );
}

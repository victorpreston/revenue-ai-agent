"use client";

import { useEffect, useRef, useState } from "react";
import { buttonStyle, fieldStyle, postJson, type PublicPlan } from "./shared";

type Status = "idle" | "sending" | "pending" | "succeeded" | "failed" | "canceled" | "timeout";

const MESSAGES: Partial<Record<Status, string>> = {
  pending: "Check your phone and enter your M-Pesa PIN to approve the payment.",
  succeeded: "Payment received. Your subscription is active.",
  canceled: "The payment was cancelled on the phone.",
  timeout: "The prompt expired before it was approved. Send it again when you are ready.",
};

export default function MpesaCheckout({ plan }: { plan: PublicPlan }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [reference, setReference] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearInterval(timer.current);
  }, []);

  const poll = (checkoutRequestId: string) => {
    const startedAt = Date.now();
    timer.current = setInterval(async () => {
      try {
        const response = await fetch(`/api/public/checkout/mpesa/${encodeURIComponent(checkoutRequestId)}`);
        const body = (await response.json()) as { status: Status; message: string | null };
        if (body.status !== "pending" || Date.now() - startedAt > 3 * 60_000) {
          clearInterval(timer.current!);
          setStatus(body.status === "pending" ? "timeout" : body.status);
          setMessage(body.status === "failed" ? (body.message ?? "M-Pesa declined the payment") : null);
        }
      } catch {
        /* keep polling; the server reconciles with M-Pesa */
      }
    }, 3_000);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setStatus("sending");
    setMessage(null);
    try {
      const result = await postJson<{ checkoutRequestId: string; reference: string }>("/api/public/checkout/mpesa", {
        planId: plan.id,
        name,
        phone,
      });
      setReference(result.reference);
      setStatus("pending");
      poll(result.checkoutRequestId);
    } catch (err) {
      setStatus("failed");
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const busy = status === "sending" || status === "pending";

  return (
    <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
      <input required placeholder="Full name or business name" value={name} onChange={(e) => setName(e.target.value)} style={fieldStyle} disabled={busy} />
      <input
        required
        inputMode="tel"
        placeholder="M-Pesa number, e.g. 0712 345 678"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        style={fieldStyle}
        disabled={busy}
      />
      <button type="submit" disabled={busy || status === "succeeded"} style={{ ...buttonStyle, background: "#16a34a", opacity: busy ? 0.6 : 1 }}>
        {status === "sending" ? "Sending prompt..." : status === "pending" ? "Waiting for PIN..." : "Pay with M-Pesa"}
      </button>
      {(MESSAGES[status] || message) && (
        <p style={{ fontSize: 13, margin: 0, color: status === "succeeded" ? "var(--success)" : status === "pending" ? "var(--text-secondary)" : "var(--danger)" }}>
          {message ?? MESSAGES[status]}
        </p>
      )}
      {reference && (
        <p style={{ color: "var(--text-muted)", fontSize: 12, margin: 0 }}>
          To renew later through Lipa na M-Pesa, use account number <strong>{reference}</strong>.
        </p>
      )}
    </form>
  );
}

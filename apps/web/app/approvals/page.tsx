"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Clock, MessageSquare, XCircle } from "lucide-react";
import { submitApproval } from "@/lib/api";

interface Approval {
  id: string;
  sessionId: string;
  question: string;
  status: "pending" | "rejected" | "executed" | "failed";
  actions: { title: string; description: string; estimatedImpact: string; category: string }[];
  results: { ok: boolean; message: string }[];
  rejectionReason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

const CARD = "bg-white/65 backdrop-blur-sm dark:bg-white/6 border-[3px] border-white dark:border-white/10 shadow-sm rounded-2xl";
const FILTERS = [
  { key: "", label: "All" },
  { key: "pending", label: "Waiting" },
  { key: "executed", label: "Done" },
  { key: "failed", label: "Failed" },
  { key: "rejected", label: "Rejected" },
] as const;

const STATUS = {
  pending: { label: "Waiting for you", icon: Clock, className: "bg-amber-500/10 text-amber-600" },
  executed: { label: "Done", icon: CheckCircle2, className: "bg-emerald-500/10 text-emerald-600" },
  failed: { label: "Partly failed", icon: XCircle, className: "bg-red-500/10 text-red-600" },
  rejected: { label: "Rejected", icon: XCircle, className: "bg-black/5 text-muted-foreground dark:bg-white/10" },
} as const;

const when = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export default function ApprovalsPage() {
  const [filter, setFilter] = useState<string>("");
  const [items, setItems] = useState<Approval[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async (status: string) => {
    const response = await fetch(`/api/approvals${status ? `?status=${status}` : ""}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Approval[];
  }, []);

  useEffect(() => {
    let cancelled = false;
    load(filter)
      .then((data) => {
        if (!cancelled) {
          setItems(data);
          setError(null);
        }
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [filter, load]);

  const decide = async (approval: Approval, approved: boolean) => {
    const reason = approved ? undefined : (window.prompt("Why are you rejecting this? (optional)") ?? undefined);
    setBusy(approval.id);
    try {
      await submitApproval(approval.sessionId, approved, undefined, reason);
      setItems(await load(filter));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-5 p-4 lg:p-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Approvals</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Actions the assistant proposed in chat. Nothing that moves money runs until you approve it here or in the chat.
        </p>
      </div>

      <div className="flex flex-wrap gap-1 rounded-xl bg-black/5 dark:bg-white/5 p-1 w-fit">
        {FILTERS.map((item) => (
          <button
            key={item.key}
            onClick={() => setFilter(item.key)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors ${
              filter === item.key ? "bg-white dark:bg-white/15 text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && <p className="text-sm text-red-600">Approvals could not be loaded: {error}</p>}
      {!items && !error && <p className="text-sm text-muted-foreground">Loading...</p>}
      {items && items.length === 0 && (
        <div className={`${CARD} p-8 text-center`}>
          <p className="text-sm text-muted-foreground">
            Nothing here yet. Ask the assistant in{" "}
            <Link href="/chat" className="text-primary hover:underline">
              Chat
            </Link>{" "}
            to follow up on failed payments or overdue M-Pesa renewals, and its proposals will appear here.
          </p>
        </div>
      )}

      {items?.map((approval) => {
        const status = STATUS[approval.status];
        const Icon = status.icon;
        return (
          <section key={approval.id} className={`${CARD} p-5 flex flex-col gap-3`}>
            <header className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{when(approval.createdAt)}</p>
                <p className="mt-0.5 flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <MessageSquare size={14} className="shrink-0 text-muted-foreground" />
                  <span className="truncate">{approval.question}</span>
                </p>
              </div>
              <span className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${status.className}`}>
                <Icon size={12} />
                {status.label}
              </span>
            </header>

            <ol className="flex flex-col gap-2">
              {approval.actions.map((action, index) => {
                const result = approval.results[index];
                return (
                  <li key={index} className="rounded-xl bg-black/[0.03] dark:bg-white/5 p-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-sm font-semibold text-foreground">{action.title}</p>
                      <span className="text-xs font-semibold text-emerald-600">{action.estimatedImpact}</span>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{action.description}</p>
                    {result && (
                      <p className={`mt-2 text-xs font-medium ${result.ok ? "text-emerald-600" : "text-red-600"}`}>
                        {result.ok ? "Done" : "Failed"}: {result.message}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>

            {approval.rejectionReason && <p className="text-sm text-muted-foreground">Reason: {approval.rejectionReason}</p>}

            {approval.status === "pending" && (
              <div className="flex gap-2">
                <button
                  disabled={busy === approval.id}
                  onClick={() => void decide(approval, true)}
                  className="rounded-lg bg-primary px-3.5 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {busy === approval.id ? "Working..." : "Approve and run"}
                </button>
                <button
                  disabled={busy === approval.id}
                  onClick={() => void decide(approval, false)}
                  className="rounded-lg border border-black/10 dark:border-white/10 px-3.5 py-2 text-sm font-semibold text-foreground hover:bg-black/5 disabled:opacity-50"
                >
                  Reject
                </button>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

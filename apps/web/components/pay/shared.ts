export interface PublicPlan {
  id: string;
  name: string;
  tier: string;
  amountMinor: number;
  currency: string;
  interval: "day" | "week" | "month" | "year";
  intervalCount: number;
  paypalPlanId: string | null;
  methods: ("card" | "paypal" | "mpesa")[];
}

export function formatPlanPrice(plan: PublicPlan): string {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency: plan.currency }).resolvedOptions()
    .maximumFractionDigits ?? 2;
  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: plan.currency }).format(
    plan.amountMinor / 10 ** digits,
  );
  const every = plan.intervalCount > 1 ? `${plan.intervalCount} ${plan.interval}s` : plan.interval;
  return `${amount} / ${every}`;
}

export async function postJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

export const fieldStyle: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  borderRadius: 10,
  border: "1px solid var(--border)",
  background: "var(--bg-base)",
  color: "var(--text-primary)",
  fontSize: 14,
};

export const buttonStyle: React.CSSProperties = {
  width: "100%",
  padding: "11px 14px",
  borderRadius: 10,
  border: "none",
  background: "var(--primary)",
  color: "#fff",
  fontWeight: 600,
  fontSize: 14,
  cursor: "pointer",
};

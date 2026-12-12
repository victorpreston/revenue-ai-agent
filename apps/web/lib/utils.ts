import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

let displayCurrency = "USD"

export function setDisplayCurrency(code: string) {
  displayCurrency = code
}

export function getDisplayCurrency(): string {
  return displayCurrency
}

export function currencySymbol(): string {
  if (displayCurrency === "KES") return "KSh "
  const parts = new Intl.NumberFormat("en-US", { style: "currency", currency: displayCurrency, currencyDisplay: "narrowSymbol" }).formatToParts(0)
  return parts.find((part) => part.type === "currency")?.value ?? displayCurrency
}

export function formatCurrency(value: number, compact = false): string {
  if (compact) {
    const symbol = currencySymbol()
    if (value >= 1_000_000) return `${symbol}${(value / 1_000_000).toFixed(1)}M`
    if (value >= 1_000) return `${symbol}${(value / 1_000).toFixed(1)}K`
    return `${symbol}${value.toLocaleString()}`
  }
  if (displayCurrency === "KES") {
    return `KSh ${Math.round(value).toLocaleString("en-US")}`
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: displayCurrency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value)
}

export function formatAxis(value: number): string {
  const symbol = currencySymbol()
  const magnitude = Math.abs(value)
  if (magnitude >= 1_000_000) return `${symbol}${(value / 1_000_000).toFixed(1)}M`
  if (magnitude >= 1_000) return `${symbol}${(value / 1_000).toFixed(0)}K`
  return `${symbol}${value}`
}

export function formatPercent(value: number, decimals = 1): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(decimals)}%`
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value)
}

export function deltaColor(delta: number, inverse = false): string {
  const positive = inverse ? delta < 0 : delta > 0
  if (positive) return "text-emerald-400"
  if (delta === 0) return "text-slate-400"
  return "text-rose-400"
}

export function deltaBgColor(delta: number, inverse = false): string {
  const positive = inverse ? delta < 0 : delta > 0
  if (positive) return "bg-emerald-500/10 text-emerald-400"
  if (delta === 0) return "bg-slate-500/10 text-slate-400"
  return "bg-rose-500/10 text-rose-400"
}

export function severityColor(severity: "low" | "medium" | "high" | "critical"): string {
  return {
    low: "text-emerald-400",
    medium: "text-amber-400",
    high: "text-orange-400",
    critical: "text-rose-400",
  }[severity]
}

export function severityDotColor(severity: "low" | "medium" | "high" | "critical"): string {
  return {
    low: "bg-emerald-400",
    medium: "bg-amber-400",
    high: "bg-orange-400",
    critical: "bg-rose-400",
  }[severity]
}

export function agentColor(agent: string): string {
  const colors: Record<string, string> = {
    supervisor: "#0ea5e9",
    query: "#0ea5e9",
    insights: "#f59e0b",
    forecast: "#10b981",
    action: "#ef4444",
    validator: "#2563eb",
  }
  return colors[agent.toLowerCase()] ?? "#64748b"
}

export function agentLabel(agent: string): string {
  const labels: Record<string, string> = {
    supervisor: "Supervisor",
    query: "Query Agent",
    insights: "Insights Agent",
    forecast: "Forecast Agent",
    action: "Action Agent",
    validator: "Validator",
  }
  return labels[agent.toLowerCase()] ?? agent
}

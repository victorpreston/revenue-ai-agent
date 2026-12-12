"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { clearLiveDataCache, prefetchLiveData } from "@/lib/hooks";
import { getDisplayCurrency, setDisplayCurrency } from "@/lib/utils";

const PREFETCH = [
  "/api/metrics/summary",
  "/api/metrics/mrr-trend",
  "/api/metrics/at-risk-accounts",
  "/api/forecast/mrr",
  "/api/insights/anomalies",
  "/api/insights/signals",
  "/api/insights/churn-signals",
  "/api/insights/cohort-retention",
  "/api/insights/growth-opportunities",
  "/api/insights/segment-health",
  "/api/insights/operational-alerts",
  "/api/insights/weekly-digest",
];
import { AppSidebar } from "./app-sidebar";
import { SiteHeader } from "./site-header";
import {
  SidebarInset,
  SidebarProvider,
} from "@/components/ui/sidebar";

export default function LayoutShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [currency, setCurrency] = useState(getDisplayCurrency);
  const isCheckout = pathname === "/pay" || pathname.startsWith("/pay/");

  useEffect(() => {
    if (isCheckout) return;
    let cancelled = false;
    fetch("/api/settings/currencies")
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { reporting?: string } | null) => {
        if (cancelled || !body?.reporting) return;
        if (body.reporting !== getDisplayCurrency()) clearLiveDataCache();
        setDisplayCurrency(body.reporting);
        setCurrency(body.reporting);
        prefetchLiveData(PREFETCH);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isCheckout, pathname]);

  if (isCheckout) return <>{children}</>;

  return (
    <SidebarProvider
      style={
        {
          "--sidebar-width": "calc(var(--spacing) * 72)",
          "--header-height": "calc(var(--spacing) * 12)",
        } as React.CSSProperties
      }
    >
      <AppSidebar variant="inset" className="border-r-0" />
      <SidebarInset>
        <SiteHeader />
        <div className="flex flex-1 flex-col overflow-y-auto">
          <div key={currency} className="contents">
            {children}
          </div>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

import { sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { num, query, ts } from "../db/rows.js";
import { currencyExponent } from "../lib/money.js";
import { classifyTrend, fitHolt, forecastHolt } from "./forecast.js";
import {
  DAY_MS,
  dailyMrrSeries,
  firstEventAt,
  flowsBetween,
  monthlyFlows,
  mrrAt,
  startOfUtcMonth,
  type Flows,
} from "./ledger-queries.js";
import { assessRisk } from "./risk.js";
import { mean, percentChange, round, severityFor, zScore, type Severity } from "./stats.js";

const MONTH = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const MONTH_YEAR = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const TIER_COLORS: Record<string, string> = { Enterprise: "#6c5ce7", Growth: "#2563eb", Starter: "#0ea5e9" };
const PALETTE = ["#10b981", "#f59e0b", "#ef4444", "#94a3b8"];

const toDate = (value: unknown) => (value == null ? null : new Date(value as string | Date));

export interface AnalyticsOptions {
  currency: () => string;
  mpesaGraceDays: number;
  now?: () => Date;
}

export class AnalyticsService {
  private readonly now: () => Date;

  constructor(
    private readonly db: DbOrTx,
    private readonly options: AnalyticsOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  get currency() {
    return this.options.currency();
  }

  major(minor: number): number {
    return round(minor / 10 ** currencyExponent(this.currency), 2);
  }

  private tierColor(tier: string, index: number): string {
    return TIER_COLORS[tier] ?? PALETTE[index % PALETTE.length]!;
  }

  private window(days: number, offsetDays = 0) {
    const to = new Date(this.now().getTime() - offsetDays * DAY_MS);
    return { from: new Date(to.getTime() - days * DAY_MS), to };
  }

  async summary() {
    const { from, to } = this.window(30);
    const previous = this.window(30, 30);
    const [current, start, previousStart, flows, previousFlows] = await Promise.all([
      mrrAt(this.db, to),
      mrrAt(this.db, from),
      mrrAt(this.db, previous.from),
      flowsBetween(this.db, from, to),
      flowsBetween(this.db, previous.from, previous.to),
    ]);
    const churnRate = (flows: Flows, base: number) => (base > 0 ? round((flows.churn.count / base) * 100, 1) : 0);
    const retained =
      start.mrrMinor + flows.expansion.mrrMinor + flows.contraction.mrrMinor + flows.churn.mrrMinor;
    return {
      currency: this.currency,
      mrr: this.major(current.mrrMinor),
      mrrPrev: this.major(start.mrrMinor),
      mrrDelta: round(percentChange(current.mrrMinor, start.mrrMinor), 1),
      arr: this.major(current.mrrMinor * 12),
      subscribers: current.subscribers,
      subscribersPrev: start.subscribers,
      subscribersDelta: current.subscribers - start.subscribers,
      nrr: start.mrrMinor > 0 ? round((retained / start.mrrMinor) * 100, 1) : 100,
      churnRate: churnRate(flows, start.subscribers),
      churnRatePrev: churnRate(previousFlows, previousStart.subscribers),
      arpu: current.subscribers > 0 ? this.major(current.mrrMinor / current.subscribers) : 0,
      expansionMrr: this.major(flows.expansion.mrrMinor),
      newMrr: this.major(flows.new.mrrMinor + flows.reactivation.mrrMinor),
      contractedMrr: this.major(-flows.contraction.mrrMinor),
      churnedMrr: this.major(-flows.churn.mrrMinor),
    };
  }

  async mrrTrend(months = 12) {
    const now = this.now();
    const from = startOfUtcMonth(now, -(months - 1));
    const flows = await monthlyFlows(this.db, from, now);
    let running = (await mrrAt(this.db, new Date(from.getTime() - 1))).mrrMinor;
    const trend = [];
    for (let offset = months - 1; offset >= 0; offset--) {
      const monthStart = startOfUtcMonth(now, -offset);
      const key = monthStart.toISOString().slice(0, 7);
      const month = flows.get(key) ?? { new: 0, expansion: 0, contraction: 0, churn: 0, reactivation: 0 };
      running += month.new + month.reactivation + month.expansion + month.contraction + month.churn;
      trend.push({
        month: MONTH.format(monthStart),
        monthKey: key,
        new: this.major(month.new + month.reactivation),
        expansion: this.major(month.expansion),
        contraction: this.major(month.contraction),
        churned: this.major(month.churn),
        total: this.major(running),
      });
    }
    return trend;
  }

  async tierBreakdown() {
    const rows = await query<{ tier: string; subscribers: unknown; mrr: unknown }>(
      this.db,
      sql`select tier, count(*) as subscribers, sum(mrr_minor) as mrr
          from subscriptions where mrr_minor > 0 group by tier order by sum(mrr_minor) desc`,
    );
    const total = rows.reduce((sum, row) => sum + num(row.mrr), 0);
    return rows.map((row, index) => ({
      tier: row.tier,
      subscribers: num(row.subscribers),
      mrr: this.major(num(row.mrr)),
      arpu: num(row.subscribers) ? this.major(num(row.mrr) / num(row.subscribers)) : 0,
      pct: total ? Math.round((num(row.mrr) / total) * 100) : 0,
      color: this.tierColor(row.tier, index),
    }));
  }

  async atRiskAccounts(limit = 20, tier?: string) {
    const now = this.now();
    const rows = await query<Record<string, unknown>>(
      this.db,
      sql`select s.id, c.id as customer_id, c.name, s.tier, s.mrr_minor, s.status, s.provider,
                 s.cancel_at_period_end, s.current_period_end,
                 (select count(*) from payments p where p.subscription_id = s.id and p.kind = 'charge'
                    and p.status = 'failed' and p.occurred_at > ${ts(new Date(now.getTime() - 30 * DAY_MS))}) as failed_30d,
                 (select count(*) from payments p where p.customer_id = c.id and p.kind in ('refund', 'dispute')
                    and p.occurred_at > ${ts(new Date(now.getTime() - 90 * DAY_MS))}) as refunds_90d,
                 (select count(*) from payments p where p.customer_id = c.id and p.kind = 'dispute'
                    and p.status = 'pending') as open_disputes,
                 (select max(e.occurred_at) from subscription_events e where e.subscription_id = s.id
                    and e.type = 'contraction') as last_contraction
          from subscriptions s join customers c on c.id = s.customer_id
          where s.status in ('active', 'past_due') ${tier ? sql`and s.tier = ${tier}` : sql``}`,
    );
    return rows
      .map((row) => {
        const periodEnd = toDate(row.current_period_end);
        const risk = assessRisk(
          {
            status: row.status as "active" | "past_due",
            provider: row.provider as "stripe" | "paypal" | "mpesa",
            cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
            currentPeriodEnd: periodEnd,
            failedPayments30d: num(row.failed_30d),
            refunds90d: num(row.refunds_90d),
            openDisputes: num(row.open_disputes),
            lastContractionAt: toDate(row.last_contraction),
          },
          now,
          this.options.mpesaGraceDays,
        );
        const fallbackDays = periodEnd ? Math.max(0, Math.ceil((periodEnd.getTime() - now.getTime()) / DAY_MS)) : 30;
        return {
          id: String(row.id),
          customerId: String(row.customer_id),
          name: String(row.name),
          tier: String(row.tier),
          provider: String(row.provider),
          mrr: this.major(num(row.mrr_minor)),
          riskScore: risk.score,
          daysToChurn: risk.daysToChurn ?? fallbackDays,
          signals: risk.signals,
        };
      })
      .filter((account) => account.riskScore >= 20)
      .sort((a, b) => b.riskScore - a.riskScore || b.mrr - a.mrr)
      .slice(0, limit);
  }

  async forecast() {
    const now = this.now();
    const first = await firstEventAt(this.db);
    const from = new Date(Math.max(first?.getTime() ?? now.getTime(), now.getTime() - 180 * DAY_MS));
    const series = await dailyMrrSeries(this.db, from, now);
    if (series.length < 14) {
      return { error: "Not enough history for a forecast (need 14+ days of subscription data)", data: [], stats: null };
    }
    const model = fitHolt(series.map((point) => point.mrrMinor));
    const [p30, p60, p90] = forecastHolt(model, [30, 60, 90]);
    const currentMrr = series.at(-1)!.mrrMinor;

    const data: Record<string, number | string | null>[] = [];
    for (let offset = -4; offset <= 0; offset++) {
      const monthStart = startOfUtcMonth(now, offset);
      const monthEnd = offset === 0 ? now : new Date(startOfUtcMonth(now, offset + 1).getTime() - 1);
      if (monthEnd < from) continue;
      const point = [...series].reverse().find((entry) => entry.day <= monthEnd);
      if (!point) continue;
      data.push({ month: MONTH.format(monthStart), actual: this.major(point.mrrMinor), p50: null, p80lo: null, p80hi: null, p95lo: null, p95hi: null });
    }
    for (const point of [p30!, p60!, p90!]) {
      data.push({
        month: MONTH.format(new Date(now.getTime() + point.horizon * DAY_MS)),
        actual: null,
        p50: this.major(point.mean),
        p80lo: this.major(point.ci80[0]),
        p80hi: this.major(point.ci80[1]),
        p95lo: this.major(point.ci95[0]),
        p95hi: this.major(point.ci95[1]),
      });
    }
    return {
      data,
      stats: {
        p30: this.major(p30!.mean),
        p60: this.major(p60!.mean),
        p90: this.major(p90!.mean),
        ci80: { low: this.major(p90!.ci80[0]), high: this.major(p90!.ci80[1]) },
        ci95: { low: this.major(p90!.ci95[0]), high: this.major(p90!.ci95[1]) },
        bands: {
          p30: { low: this.major(p30!.ci80[0]), high: this.major(p30!.ci80[1]) },
          p60: { low: this.major(p60!.ci80[0]), high: this.major(p60!.ci80[1]) },
          p90: { low: this.major(p90!.ci80[0]), high: this.major(p90!.ci80[1]) },
        },
        trend: classifyTrend(model),
        currentMrr: this.major(currentMrr),
        method: "Holt linear trend on daily MRR",
        historyDays: series.length,
      },
    };
  }

  async revenueByProvider(days = 30) {
    const { from, to } = this.window(days);
    const rows = await query<Record<string, unknown>>(
      this.db,
      sql`select provider,
                 coalesce(sum(amount_reporting_minor) filter (where kind = 'charge' and status = 'succeeded'), 0) as collected,
                 coalesce(sum(amount_reporting_minor) filter (where kind in ('refund', 'dispute') and status = 'succeeded'), 0) as refunded,
                 count(*) filter (where kind = 'charge' and status = 'succeeded') as succeeded,
                 count(*) filter (where kind = 'charge' and status = 'failed') as failed
          from payments where occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}
          group by provider order by provider`,
    );
    return rows.map((row) => {
      const attempts = num(row.succeeded) + num(row.failed);
      return {
        provider: String(row.provider),
        collected: this.major(num(row.collected)),
        refunded: this.major(num(row.refunded)),
        net: this.major(num(row.collected) - num(row.refunded)),
        successfulPayments: num(row.succeeded),
        failedPayments: num(row.failed),
        failureRate: attempts ? round((num(row.failed) / attempts) * 100, 1) : 0,
      };
    });
  }

  async failedPayments(days = 30, provider?: string, limit = 50) {
    const { from } = this.window(days);
    const rows = await query<Record<string, unknown>>(
      this.db,
      sql`select p.id, p.provider, p.external_id, p.amount_reporting_minor, p.amount_minor, p.currency,
                 p.failure_code, p.failure_message, p.occurred_at, p.subscription_id, c.id as customer_id, c.name
          from payments p left join customers c on c.id = p.customer_id
          where p.kind = 'charge' and p.status = 'failed' and p.occurred_at > ${ts(from)}
            ${provider ? sql`and p.provider = ${provider}` : sql``}
          order by p.occurred_at desc limit ${limit}`,
    );
    return rows.map((row) => ({
      paymentId: String(row.id),
      provider: String(row.provider),
      externalId: String(row.external_id),
      customerId: row.customer_id ? String(row.customer_id) : null,
      customer: row.name ? String(row.name) : "Unknown",
      subscriptionId: row.subscription_id ? String(row.subscription_id) : null,
      amount: this.major(num(row.amount_reporting_minor)),
      originalAmount: `${(num(row.amount_minor) / 10 ** currencyExponent(String(row.currency))).toFixed(currencyExponent(String(row.currency)))} ${String(row.currency)}`,
      failureCode: row.failure_code ? String(row.failure_code) : null,
      failureMessage: row.failure_message ? String(row.failure_message) : null,
      occurredAt: toDate(row.occurred_at)!.toISOString(),
    }));
  }

  private async weeklyValues(statement: (from: Date, to: Date) => ReturnType<typeof sql>, weeks = 13) {
    const now = this.now();
    const values: number[] = [];
    for (let week = weeks - 1; week >= 0; week--) {
      const to = new Date(now.getTime() - week * 7 * DAY_MS);
      const from = new Date(to.getTime() - 7 * DAY_MS);
      const [row] = await query<{ value: unknown }>(this.db, statement(from, to));
      values.push(num(row?.value));
    }
    return { current: values.at(-1)!, history: values.slice(0, -1) };
  }

  async anomalies() {
    const checks: {
      metric: string;
      label: string;
      badWhen: "up" | "down";
      money: boolean;
      statement: (from: Date, to: Date) => ReturnType<typeof sql>;
    }[] = [
      {
        metric: "churned_mrr",
        label: "Churned MRR",
        badWhen: "up",
        money: true,
        statement: (from, to) =>
          sql`select coalesce(-sum(mrr_delta_minor), 0) as value from subscription_events where type = 'churn' and occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}`,
      },
      {
        metric: "contraction_mrr",
        label: "Contraction MRR",
        badWhen: "up",
        money: true,
        statement: (from, to) =>
          sql`select coalesce(-sum(mrr_delta_minor), 0) as value from subscription_events where type = 'contraction' and occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}`,
      },
      {
        metric: "new_mrr",
        label: "New MRR",
        badWhen: "down",
        money: true,
        statement: (from, to) =>
          sql`select coalesce(sum(mrr_delta_minor), 0) as value from subscription_events where type in ('new', 'reactivation') and occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}`,
      },
      {
        metric: "failed_payments",
        label: "Failed payments",
        badWhen: "up",
        money: false,
        statement: (from, to) =>
          sql`select count(*) as value from payments where kind = 'charge' and status = 'failed' and occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}`,
      },
      {
        metric: "refunds",
        label: "Refunds and disputes",
        badWhen: "up",
        money: true,
        statement: (from, to) =>
          sql`select coalesce(sum(amount_reporting_minor), 0) as value from payments where kind in ('refund', 'dispute') and occurred_at > ${ts(from)} and occurred_at <= ${ts(to)}`,
      },
    ];

    const found: {
      id: string;
      metric: string;
      metricLabel: string;
      title: string;
      explanation: string;
      severity: Severity;
      zScore: number;
      timestamp: string;
      affectedMrr: number;
    }[] = [];
    for (const check of checks) {
      const { current, history } = await this.weeklyValues(check.statement);
      const z = zScore(current, history);
      if (z === null) continue;
      const adverse = check.badWhen === "up" ? z > 0 : z < 0;
      const severity = severityFor(z);
      if (!severity) continue;
      const baseline = mean(history);
      const change = round(percentChange(current, baseline), 0);
      const show = (value: number) =>
        check.money
          ? fullMoney(this.major(value), this.currency)
          : String(Math.round(value));
      found.push({
        id: check.metric,
        metric: check.metric,
        metricLabel: check.label,
        title: `${check.label} ${change >= 0 ? "up" : "down"} ${Math.abs(change)}% this week`,
        explanation: `${check.label} was ${show(current)} in the last 7 days against a 12-week average of ${show(baseline)} (z = ${round(z, 1)}). ${adverse ? "This is moving in the wrong direction." : "This is moving in a healthy direction."}`,
        severity: adverse ? severity : "low",
        zScore: round(Math.abs(z), 1),
        timestamp: "Last 7 days",
        affectedMrr: check.money ? this.major(Math.abs(current - baseline)) : 0,
      });
    }
    const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    return found.sort((a, b) => rank[a.severity] - rank[b.severity] || b.zScore - a.zScore);
  }

  async signals() {
    const { from, to } = this.window(30);
    const previous = this.window(30, 30);
    const [summary, flows, previousFlows, concentration] = await Promise.all([
      this.summary(),
      flowsBetween(this.db, from, to),
      flowsBetween(this.db, previous.from, previous.to),
      query<{ top: unknown; total: unknown }>(
        this.db,
        sql`with ranked as (select sum(mrr_minor) as mrr from subscriptions where mrr_minor > 0 group by customer_id order by 1 desc)
            select (select coalesce(sum(mrr), 0) from (select mrr from ranked limit 10) t) as top,
                   (select coalesce(sum(mrr), 0) from ranked) as total`,
      ),
    ]);
    const money = (value: number) => compactMoney(value, this.currency);
    const growth = summary.mrr - summary.mrrPrev;
    const expansionDelta = percentChange(flows.expansion.mrrMinor, previousFlows.expansion.mrrMinor);
    const contractionDelta = percentChange(-flows.contraction.mrrMinor, -previousFlows.contraction.mrrMinor);
    const top = num(concentration[0]?.top);
    const total = num(concentration[0]?.total);
    const share = total ? Math.round((top / total) * 100) : 0;
    return [
      {
        label: "MRR Growth (30d)",
        value: `${growth >= 0 ? "+" : "-"}${money(Math.abs(growth))}`,
        delta: `${summary.mrrDelta >= 0 ? "+" : ""}${summary.mrrDelta}%`,
        trend: growth > 0 ? "up" : growth < 0 ? "down" : "neutral",
        note: `Net of new, expansion, contraction and churn`,
        colorKey: "amber",
      },
      {
        label: "Expansion MRR",
        value: money(this.major(flows.expansion.mrrMinor)),
        delta: `${expansionDelta >= 0 ? "+" : ""}${round(expansionDelta, 0)}%`,
        trend: expansionDelta > 0 ? "up" : expansionDelta < 0 ? "down" : "neutral",
        note: "vs previous 30 days",
        colorKey: "pink",
      },
      {
        label: "Contraction MRR",
        value: money(this.major(-flows.contraction.mrrMinor)),
        delta: `${contractionDelta >= 0 ? "+" : ""}${round(contractionDelta, 0)}%`,
        trend: contractionDelta > 0 ? "down" : contractionDelta < 0 ? "up" : "neutral",
        note: "vs previous 30 days",
        colorKey: "orange",
      },
      {
        label: "MRR Concentration",
        value: `${share}%`,
        delta: "top 10 accounts",
        trend: "neutral",
        note: share >= 50 ? "Risk: high" : share >= 30 ? "Risk: moderate" : "Risk: low",
        colorKey: "sky",
      },
    ];
  }

  async churnSignals() {
    const now = this.now();
    const signal = async (label: string, severity: Severity, where: ReturnType<typeof sql>) => {
      const [row] = await query<{ accounts: unknown; mrr: unknown }>(
        this.db,
        sql`select count(distinct s.customer_id) as accounts, coalesce(sum(s.mrr_minor), 0) as mrr
            from subscriptions s where s.status in ('active', 'past_due') and ${where}`,
      );
      return { signal: label, accounts: num(row?.accounts), mrrAtRisk: this.major(num(row?.mrr)), severity };
    };
    const signals = await Promise.all([
      signal("Payment past due", "critical", sql`s.status = 'past_due'`),
      signal("Scheduled to cancel at period end", "high", sql`s.cancel_at_period_end`),
      signal(
        "Failed payment in last 14 days",
        "high",
        sql`exists (select 1 from payments p where p.subscription_id = s.id and p.kind = 'charge' and p.status = 'failed' and p.occurred_at > ${ts(new Date(now.getTime() - 14 * DAY_MS))})`,
      ),
      signal(
        "Open payment dispute",
        "high",
        sql`exists (select 1 from payments p where p.customer_id = s.customer_id and p.kind = 'dispute' and p.status = 'pending')`,
      ),
      signal(
        "Downgraded in last 60 days",
        "medium",
        sql`exists (select 1 from subscription_events e where e.subscription_id = s.id and e.type = 'contraction' and e.occurred_at > ${ts(new Date(now.getTime() - 60 * DAY_MS))})`,
      ),
      signal(
        "M-Pesa renewal due within 3 days",
        "medium",
        sql`s.provider = 'mpesa' and s.status = 'active' and s.current_period_end <= ${ts(new Date(now.getTime() + 3 * DAY_MS))}`,
      ),
    ]);
    return signals.filter((item) => item.accounts > 0);
  }

  async cohortRetention(cohorts = 5, horizon = 5) {
    const now = this.now();
    const rows = await query<{ cohort: unknown; started_at: unknown; canceled_at: unknown }>(
      this.db,
      sql`select to_char(started_at at time zone 'UTC', 'YYYY-MM') as cohort, started_at, canceled_at
          from subscriptions
          where ever_counted and started_at >= ${ts(startOfUtcMonth(now, -cohorts))} and started_at < ${ts(startOfUtcMonth(now))}`,
    );
    const result = [];
    for (let offset = cohorts; offset >= 1; offset--) {
      const cohortStart = startOfUtcMonth(now, -offset);
      const key = cohortStart.toISOString().slice(0, 7);
      const members = rows.filter((row) => String(row.cohort) === key);
      const entry: Record<string, string | number | null> = { cohort: MONTH_YEAR.format(cohortStart), size: members.length };
      for (let month = 1; month <= horizon; month++) {
        const checkpoint = startOfUtcMonth(cohortStart, month);
        if (checkpoint > now || members.length === 0) {
          entry[`m${month}`] = null;
          continue;
        }
        const retained = members.filter((row) => {
          const canceled = toDate(row.canceled_at);
          return !canceled || canceled >= checkpoint;
        }).length;
        entry[`m${month}`] = Math.round((retained / members.length) * 100);
      }
      result.push(entry);
    }
    return result;
  }

  async growthOpportunities(limit = 10) {
    const now = this.now();
    const rows = await query<Record<string, unknown>>(
      this.db,
      sql`select s.id, c.name, s.tier, s.mrr_minor, s.interval, s.started_at,
                 (select count(*) from payments p where p.subscription_id = s.id and p.kind = 'charge' and p.status = 'succeeded') as paid,
                 (select count(*) from payments p where p.subscription_id = s.id and p.kind = 'charge' and p.status = 'failed'
                    and p.occurred_at > ${ts(new Date(now.getTime() - 180 * DAY_MS))}) as failed,
                 (select count(*) from subscription_events e where e.subscription_id = s.id and e.type = 'expansion'
                    and e.occurred_at > ${ts(new Date(now.getTime() - 120 * DAY_MS))}) as expansions
          from subscriptions s join customers c on c.id = s.customer_id
          where s.status = 'active' and not s.cancel_at_period_end and s.mrr_minor > 0`,
    );
    const opportunities = [];
    for (const row of rows) {
      const started = toDate(row.started_at)!;
      const tenureMonths = Math.floor((now.getTime() - started.getTime()) / (30 * DAY_MS));
      const mrr = num(row.mrr_minor);
      if (num(row.expansions) > 0) {
        opportunities.push({
          id: `${String(row.id)}-upgrade`,
          name: String(row.name),
          tier: String(row.tier),
          mrr: this.major(mrr),
          signal: `Expanded ${num(row.expansions)}x in the last 120 days`,
          potential: `Upgrade candidate`,
          readiness: Math.min(95, 60 + 10 * num(row.expansions) + Math.min(tenureMonths, 12)),
        });
      } else if (row.interval === "month" && tenureMonths >= 6 && num(row.failed) === 0 && num(row.paid) >= 6) {
        opportunities.push({
          id: `${String(row.id)}-annual`,
          name: String(row.name),
          tier: String(row.tier),
          mrr: this.major(mrr),
          signal: `${num(row.paid)} on-time payments, none failed in 6 months`,
          potential: `${compactMoney(this.major(mrr * 12), this.currency)} annual prepay`,
          readiness: Math.min(92, 50 + 3 * tenureMonths),
        });
      }
    }
    return opportunities.sort((a, b) => b.readiness - a.readiness || b.mrr - a.mrr).slice(0, limit);
  }

  async segmentHealth() {
    const now = this.now();
    const from = new Date(now.getTime() - 90 * DAY_MS);
    const monthAgo = new Date(now.getTime() - 30 * DAY_MS);
    const tiers = await query<{ tier: string; accounts: unknown; mrr: unknown; past_due: unknown }>(
      this.db,
      sql`select tier, count(*) as accounts, sum(mrr_minor) as mrr, count(*) filter (where status = 'past_due') as past_due
          from subscriptions where mrr_minor > 0 group by tier order by sum(mrr_minor) desc`,
    );
    return Promise.all(
      tiers.map(async (row, index) => {
        const [start, flows, monthAgoMrr] = await Promise.all([
          mrrAt(this.db, from, row.tier),
          flowsBetween(this.db, from, now, row.tier),
          mrrAt(this.db, monthAgo, row.tier),
        ]);
        const churnRate = start.subscribers > 0 ? round((flows.churn.count / start.subscribers) * 100, 1) : 0;
        const retained = start.mrrMinor + flows.expansion.mrrMinor + flows.contraction.mrrMinor + flows.churn.mrrMinor;
        const nrr = start.mrrMinor > 0 ? round((retained / start.mrrMinor) * 100, 0) : 100;
        const pastDueShare = num(row.accounts) ? num(row.past_due) / num(row.accounts) : 0;
        const health = Math.round(Math.max(0, Math.min(100, 85 - churnRate * 3 - pastDueShare * 40 + (nrr - 100) * 0.5)));
        const change = percentChange(num(row.mrr), monthAgoMrr.mrrMinor);
        return {
          tier: row.tier,
          health,
          accounts: num(row.accounts),
          mrr: this.major(num(row.mrr)),
          churnRate,
          nrr,
          trend: change > 1 ? "up" : change < -1 ? "down" : "stable",
          color: this.tierColor(row.tier, index),
        };
      }),
    );
  }

  async operationalAlerts() {
    const now = this.now();
    const [failed, pastDue, stuckMpesa, webhookFailures] = await Promise.all([
      query<{ count: unknown; amount: unknown }>(
        this.db,
        sql`select count(*) as count, coalesce(sum(amount_reporting_minor), 0) as amount from payments
            where kind = 'charge' and status = 'failed' and occurred_at > ${ts(new Date(now.getTime() - 30 * DAY_MS))}`,
      ),
      query<{ count: unknown; mrr: unknown }>(
        this.db,
        sql`select count(*) as count, coalesce(sum(mrr_minor), 0) as mrr from subscriptions where status = 'past_due'`,
      ),
      query<{ count: unknown }>(
        this.db,
        sql`select count(*) as count from mpesa_requests where status = 'pending' and created_at < ${ts(new Date(now.getTime() - 10 * 60_000))}`,
      ),
      query<{ count: unknown }>(
        this.db,
        sql`select count(*) as count from webhook_events where status = 'failed' and received_at > ${ts(new Date(now.getTime() - DAY_MS))}`,
      ),
    ]);
    const money = (minor: number) => compactMoney(this.major(minor), this.currency);
    return [
      {
        id: "failed-payments",
        label: "Failed payments",
        value: `${num(failed[0]?.count)} in 30d`,
        sub: `${money(num(failed[0]?.amount))} not collected`,
        status: num(failed[0]?.count) > 0 ? "critical" : "info",
      },
      {
        id: "past-due",
        label: "Past-due subscriptions",
        value: `${num(pastDue[0]?.count)} accounts`,
        sub: `${money(num(pastDue[0]?.mrr))} MRR at risk`,
        status: num(pastDue[0]?.count) > 0 ? "warning" : "info",
      },
      {
        id: "mpesa-pending",
        label: "Unconfirmed M-Pesa requests",
        value: `${num(stuckMpesa[0]?.count)} pending`,
        sub: "Older than 10 minutes, reconciled by STK query",
        status: num(stuckMpesa[0]?.count) > 0 ? "warning" : "info",
      },
      {
        id: "webhook-failures",
        label: "Webhook failures",
        value: `${num(webhookFailures[0]?.count)} in 24h`,
        sub: "Providers retry failed deliveries",
        status: num(webhookFailures[0]?.count) > 0 ? "critical" : "info",
      },
    ];
  }

  async weeklyDigest() {
    const [summary, anomalies, risks] = await Promise.all([this.summary(), this.anomalies(), this.atRiskAccounts(3)]);
    const money = (value: number) => compactMoney(value, this.currency);
    const highlights: { type: "info" | "warning" | "positive"; title: string; text: string }[] = [
      {
        type: summary.mrrDelta >= 0 ? "positive" : "warning",
        title: "Revenue",
        text: `MRR is ${money(summary.mrr)}, ${summary.mrrDelta >= 0 ? "up" : "down"} ${Math.abs(summary.mrrDelta)}% over 30 days. New ${money(summary.newMrr)}, expansion ${money(summary.expansionMrr)}, churn ${money(summary.churnedMrr)}.`,
      },
    ];
    const worst = anomalies.find((item) => item.severity !== "low");
    highlights.push(
      worst
        ? { type: "warning", title: worst.metricLabel, text: worst.explanation }
        : { type: "info", title: "Anomalies", text: "No metric moved outside its normal weekly range." },
    );
    highlights.push(
      risks.length
        ? {
            type: "warning",
            title: "Accounts at risk",
            text: `${risks.map((risk) => `${risk.name} (${risk.signals[0]})`).join(", ")}.`,
          }
        : { type: "positive", title: "Accounts at risk", text: "No subscription shows a payment risk signal." },
    );
    return {
      generatedAt: new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(this.now()) + " UTC",
      highlights,
    };
  }
}

const LOCAL_SYMBOLS: Record<string, string> = { KES: "KSh " };

export function fullMoney(value: number, currency: string): string {
  const symbol = LOCAL_SYMBOLS[currency];
  if (symbol) return `${value < 0 ? "-" : ""}${symbol}${Math.round(Math.abs(value)).toLocaleString("en-US")}`;
  return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(value);
}

export function compactMoney(value: number, currency: string): string {
  const compact = Math.abs(value) >= 10_000;
  const options = { notation: compact ? "compact" : "standard", maximumFractionDigits: compact ? 1 : 0 } as const;
  const symbol = LOCAL_SYMBOLS[currency];
  if (symbol) {
    const amount = new Intl.NumberFormat("en-US", options).format(Math.abs(value));
    return `${value < 0 ? "-" : ""}${symbol}${amount}`;
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency, ...options }).format(value);
}

export interface RiskInput {
  status: "active" | "past_due";
  provider: "stripe" | "paypal" | "mpesa";
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
  failedPayments30d: number;
  refunds90d: number;
  openDisputes: number;
  lastContractionAt: Date | null;
}

export interface RiskAssessment {
  score: number;
  signals: string[];
  daysToChurn: number | null;
}

const DAY_MS = 86_400_000;

export function assessRisk(input: RiskInput, now: Date, mpesaGraceDays: number): RiskAssessment {
  let score = 0;
  const signals: string[] = [];
  const daysUntil = (date: Date) => Math.max(0, Math.ceil((date.getTime() - now.getTime()) / DAY_MS));

  if (input.cancelAtPeriodEnd) {
    score += 45;
    signals.push("Cancels at period end");
  }
  if (input.status === "past_due") {
    score += 40;
    signals.push("Payment past due");
  }
  if (input.failedPayments30d > 0) {
    score += Math.min(30, 15 * input.failedPayments30d);
    signals.push(`${input.failedPayments30d} failed payment${input.failedPayments30d > 1 ? "s" : ""} in 30d`);
  }
  if (input.openDisputes > 0) {
    score += 25;
    signals.push("Open dispute");
  } else if (input.refunds90d > 0) {
    score += 10;
    signals.push("Refund in last 90d");
  }
  if (input.lastContractionAt && now.getTime() - input.lastContractionAt.getTime() <= 60 * DAY_MS) {
    score += 15;
    signals.push("Downgraded in last 60d");
  }
  if (
    input.provider === "mpesa" &&
    input.status === "active" &&
    input.currentPeriodEnd &&
    input.currentPeriodEnd.getTime() - now.getTime() <= 3 * DAY_MS
  ) {
    score += 10;
    signals.push("M-Pesa renewal due");
  }

  let daysToChurn: number | null = null;
  if (input.currentPeriodEnd) {
    if (input.cancelAtPeriodEnd) daysToChurn = daysUntil(input.currentPeriodEnd);
    else if (input.status === "past_due") {
      const graceDays = input.provider === "mpesa" ? mpesaGraceDays : 14;
      daysToChurn = daysUntil(new Date(input.currentPeriodEnd.getTime() + graceDays * DAY_MS));
    }
  }

  return { score: Math.min(score, 99), signals, daysToChurn };
}

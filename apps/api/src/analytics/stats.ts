export function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1));
}

export function zScore(current: number, history: number[]): number | null {
  const std = standardDeviation(history);
  if (history.length < 4 || std === 0) return null;
  return (current - mean(history)) / std;
}

export type Severity = "critical" | "high" | "medium" | "low";

export function severityFor(z: number): Severity | null {
  const magnitude = Math.abs(z);
  if (magnitude >= 3) return "critical";
  if (magnitude >= 2) return "high";
  if (magnitude >= 1.5) return "medium";
  if (magnitude >= 1) return "low";
  return null;
}

export function percentChange(current: number, previous: number): number {
  if (previous === 0) return current === 0 ? 0 : 100;
  return ((current - previous) / Math.abs(previous)) * 100;
}

export const round = (value: number, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

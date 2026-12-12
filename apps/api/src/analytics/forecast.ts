export interface HoltModel {
  alpha: number;
  beta: number;
  level: number;
  trend: number;
  residualStd: number;
}

export interface ForecastPoint {
  horizon: number;
  mean: number;
  ci80: [number, number];
  ci95: [number, number];
}

const Z80 = 1.2816;
const Z95 = 1.96;

function runHolt(series: number[], alpha: number, beta: number) {
  let level = series[0]!;
  let trend = series[1]! - series[0]!;
  let sse = 0;
  const residuals: number[] = [];
  for (let i = 1; i < series.length; i++) {
    const forecast = level + trend;
    const error = series[i]! - forecast;
    residuals.push(error);
    sse += error * error;
    const previousLevel = level;
    level = alpha * series[i]! + (1 - alpha) * (level + trend);
    trend = beta * (level - previousLevel) + (1 - beta) * trend;
  }
  return { level, trend, sse, residuals };
}

export function fitHolt(series: number[]): HoltModel {
  if (series.length < 3) throw new Error("Holt's method needs at least 3 observations");
  let best: (ReturnType<typeof runHolt> & { alpha: number; beta: number }) | null = null;
  for (let alpha = 0.05; alpha <= 0.951; alpha += 0.05) {
    for (let beta = 0.01; beta <= 0.501; beta += 0.03) {
      const result = runHolt(series, alpha, beta);
      if (!best || result.sse < best.sse) best = { ...result, alpha, beta };
    }
  }
  const residuals = best!.residuals.slice(1);
  const mean = residuals.reduce((sum, value) => sum + value, 0) / Math.max(residuals.length, 1);
  const variance =
    residuals.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(residuals.length - 1, 1);
  return {
    alpha: best!.alpha,
    beta: best!.beta,
    level: best!.level,
    trend: best!.trend,
    residualStd: Math.sqrt(variance),
  };
}

export function forecastHolt(model: HoltModel, horizons: number[]): ForecastPoint[] {
  return horizons.map((h) => {
    const mean = model.level + h * model.trend;
    let varianceFactor = 1;
    for (let j = 1; j < h; j++) varianceFactor += (model.alpha * (1 + j * model.beta)) ** 2;
    const std = model.residualStd * Math.sqrt(varianceFactor);
    const floor = (value: number) => Math.max(0, value);
    return {
      horizon: h,
      mean: floor(mean),
      ci80: [floor(mean - Z80 * std), floor(mean + Z80 * std)],
      ci95: [floor(mean - Z95 * std), floor(mean + Z95 * std)],
    };
  });
}

export function classifyTrend(model: HoltModel, daysPerMonth = 30): "growing" | "declining" | "stable" {
  if (model.level <= 0) return model.trend > 0 ? "growing" : "stable";
  const monthlyChange = (model.trend * daysPerMonth) / model.level;
  if (monthlyChange > 0.005) return "growing";
  if (monthlyChange < -0.005) return "declining";
  return "stable";
}

import { describe, expect, it } from "vitest";
import { classifyTrend, fitHolt, forecastHolt } from "../src/analytics/forecast.js";
import { assessRisk } from "../src/analytics/risk.js";
import { compactMoney, fullMoney } from "../src/analytics/service.js";
import { severityFor, zScore } from "../src/analytics/stats.js";
import { historyTurns } from "../src/agent/runner.js";
import { classifyMovement } from "../src/ledger/subscriptions.js";
import { canTransition } from "../src/ledger/payments.js";
import { convertMinor, currencyExponent, monthlyAmountMinor, toMinor } from "../src/lib/money.js";
import { addInterval, parseStkCallback } from "../src/providers/mpesa/billing.js";
import { stkResultState } from "../src/providers/mpesa/client.js";
import {
  accountReference,
  darajaTimestamp,
  InvalidPhoneError,
  normalizeKenyanPhone,
  parseDarajaTimestamp,
  stkPassword,
  transactionDesc,
  wholeShillings,
} from "../src/providers/mpesa/format.js";
import { assertPaypalCertUrl, PaypalSignatureError } from "../src/providers/paypal/signature.js";

describe("money", () => {
  it("knows currency exponents", () => {
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("kes")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
  });

  it("parses decimal strings without float drift", () => {
    expect(toMinor("19.99", "USD")).toBe(1999);
    expect(toMinor("0.29", "USD")).toBe(29);
    expect(toMinor(1500, "JPY")).toBe(1500);
  });

  it("converts between currencies through major units", () => {
    expect(convertMinor(650_000, "KES", "USD", 0.0077)).toBe(5005);
    expect(convertMinor(1000, "JPY", "USD", 0.0066)).toBe(660);
    expect(convertMinor(1234, "USD", "usd", 99)).toBe(1234);
  });

  it("normalizes billing intervals to a monthly amount", () => {
    expect(monthlyAmountMinor(120_000, "year", 1)).toBe(10_000);
    expect(monthlyAmountMinor(30_000, "month", 3)).toBe(10_000);
    expect(monthlyAmountMinor(1_000, "week", 1)).toBe(4333);
  });
});

describe("M-Pesa formatting", () => {
  it.each([
    ["0712345678", "254712345678"],
    ["+254 712 345 678", "254712345678"],
    ["254112345678", "254112345678"],
    ["0112-345-678", "254112345678"],
    ["712345678", "254712345678"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeKenyanPhone(input)).toBe(expected);
  });

  it.each(["0812345678", "25471234567", "12345", "+1 415 555 0100"])("rejects %s", (input) => {
    expect(() => normalizeKenyanPhone(input)).toThrow(InvalidPhoneError);
  });

  it("formats timestamps in Nairobi time", () => {
    expect(darajaTimestamp(new Date("2026-01-31T21:30:05Z"))).toBe("20260201003005");
    expect(parseDarajaTimestamp("20260201003005").toISOString()).toBe("2026-01-31T21:30:05.000Z");
    expect(parseDarajaTimestamp(20191219102115).toISOString()).toBe("2019-12-19T07:21:15.000Z");
  });

  it("builds the STK password from shortcode, passkey and timestamp", () => {
    expect(stkPassword("174379", "key", "20260101000000")).toBe(Buffer.from("174379key20260101000000").toString("base64"));
  });

  it("keeps references and descriptions inside Daraja limits", () => {
    expect(accountReference("KP-ABCD 1234-XYZ")).toBe("KPABCD1234XY");
    expect(transactionDesc("Growth plan (monthly)!")).toBe("Growth plan m");
    expect(() => accountReference("--")).toThrow();
  });

  it("only accepts whole shillings", () => {
    expect(wholeShillings(650_000)).toBe(6500);
    expect(() => wholeShillings(650_050)).toThrow();
    expect(() => wholeShillings(0)).toThrow();
  });

  it("maps STK result codes", () => {
    expect(stkResultState("0")).toBe("succeeded");
    expect(stkResultState(1032)).toBe("canceled");
    expect(stkResultState("1037")).toBe("timeout");
    expect(stkResultState("1")).toBe("failed");
    expect(stkResultState(undefined)).toBe("pending");
  });

  it("parses a successful STK callback", () => {
    const callback = parseStkCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: "29115-34620561-1",
          CheckoutRequestID: "ws_CO_191220191020363925",
          ResultCode: 0,
          ResultDesc: "The service request is processed successfully.",
          CallbackMetadata: {
            Item: [
              { Name: "Amount", Value: 1.0 },
              { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" },
              { Name: "Balance" },
              { Name: "TransactionDate", Value: 20191219102115 },
              { Name: "PhoneNumber", Value: 254708374149 },
            ],
          },
        },
      },
    });
    expect(callback).toMatchObject({
      checkoutRequestId: "ws_CO_191220191020363925",
      resultCode: "0",
      amount: 1,
      receiptNumber: "NLJ7RT61SV",
      phone: "254708374149",
    });
    expect(callback.transactionDate?.toISOString()).toBe("2019-12-19T07:21:15.000Z");
  });

  it("parses a cancelled STK callback without metadata", () => {
    const callback = parseStkCallback({
      Body: { stkCallback: { MerchantRequestID: "1", CheckoutRequestID: "ws_1", ResultCode: 1032, ResultDesc: "Request cancelled by user" } },
    });
    expect(callback).toMatchObject({ resultCode: "1032", amount: null, receiptNumber: null });
  });

  it("rejects bodies that are not STK callbacks", () => {
    expect(() => parseStkCallback({ hello: "world" })).toThrow();
  });

  it("adds months without overflowing short months", () => {
    expect(addInterval(new Date("2026-01-31T10:00:00Z"), "month", 1).toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(addInterval(new Date("2028-01-31T10:00:00Z"), "month", 1).toISOString()).toBe("2028-02-29T10:00:00.000Z");
    expect(addInterval(new Date("2026-03-15T00:00:00Z"), "year", 1).toISOString()).toBe("2027-03-15T00:00:00.000Z");
  });
});

describe("ledger rules", () => {
  it("classifies MRR movements", () => {
    expect(classifyMovement(0, 100, false)).toEqual({ type: "new", subscriberDelta: 1 });
    expect(classifyMovement(0, 100, true)).toEqual({ type: "reactivation", subscriberDelta: 1 });
    expect(classifyMovement(100, 150, true)).toEqual({ type: "expansion", subscriberDelta: 0 });
    expect(classifyMovement(150, 100, true)).toEqual({ type: "contraction", subscriberDelta: 0 });
    expect(classifyMovement(100, 0, true)).toEqual({ type: "churn", subscriberDelta: -1 });
    expect(classifyMovement(100, 100, true)).toBeNull();
  });

  it("never moves a payment out of a final state", () => {
    expect(canTransition("pending", "succeeded")).toBe(true);
    expect(canTransition("failed", "succeeded")).toBe(true);
    expect(canTransition("succeeded", "failed")).toBe(false);
    expect(canTransition("failed", "pending")).toBe(false);
    expect(canTransition("canceled", "succeeded")).toBe(false);
  });
});

describe("forecast", () => {
  it("recovers a linear trend and widens intervals with the horizon", () => {
    const series = Array.from({ length: 120 }, (_, day) => 100_000 + day * 250 + Math.sin(day) * 400);
    const model = fitHolt(series);
    const [p30, p90] = forecastHolt(model, [30, 90]);
    expect(p30!.mean).toBeGreaterThan(series.at(-1)! + 30 * 200);
    expect(p30!.mean).toBeLessThan(series.at(-1)! + 30 * 300);
    expect(p90!.ci95[1] - p90!.ci95[0]).toBeGreaterThan(p30!.ci95[1] - p30!.ci95[0]);
    expect(p30!.ci80[0]).toBeGreaterThan(p30!.ci95[0]);
    expect(classifyTrend(model)).toBe("growing");
  });

  it("reports a flat series as stable and never forecasts below zero", () => {
    const model = fitHolt(Array.from({ length: 60 }, () => 5_000));
    expect(classifyTrend(model)).toBe("stable");
    const declining = fitHolt(Array.from({ length: 60 }, (_, day) => Math.max(0, 6_000 - day * 100)));
    expect(forecastHolt(declining, [90])[0]!.mean).toBe(0);
  });
});

describe("anomaly statistics", () => {
  it("computes z-scores and refuses flat or short histories", () => {
    expect(zScore(20, [10, 12, 8, 10, 11, 9])).toBeGreaterThan(5);
    expect(zScore(10, [10, 10, 10, 10])).toBeNull();
    expect(zScore(10, [1, 2])).toBeNull();
    expect(severityFor(3.2)).toBe("critical");
    expect(severityFor(-2.1)).toBe("high");
    expect(severityFor(0.5)).toBeNull();
  });
});

describe("risk scoring", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const base = {
    status: "active" as const,
    provider: "stripe" as const,
    cancelAtPeriodEnd: false,
    currentPeriodEnd: new Date("2026-06-20T00:00:00Z"),
    failedPayments30d: 0,
    refunds90d: 0,
    openDisputes: 0,
    lastContractionAt: null,
  };

  it("scores a healthy account at zero", () => {
    expect(assessRisk(base, now, 7)).toEqual({ score: 0, signals: [], daysToChurn: null });
  });

  it("stacks payment signals and caps the score", () => {
    const risk = assessRisk(
      { ...base, status: "past_due", cancelAtPeriodEnd: true, failedPayments30d: 3, openDisputes: 1 },
      now,
      7,
    );
    expect(risk.score).toBe(99);
    expect(risk.signals).toContain("Payment past due");
    expect(risk.daysToChurn).toBe(19);
  });

  it("uses the M-Pesa grace period for past-due M-Pesa subscriptions", () => {
    const risk = assessRisk(
      { ...base, provider: "mpesa", status: "past_due", currentPeriodEnd: new Date("2026-05-30T00:00:00Z") },
      now,
      7,
    );
    expect(risk.daysToChurn).toBe(5);
  });
});

describe("PayPal certificate URLs", () => {
  it("accepts PayPal hosts over HTTPS only", () => {
    expect(assertPaypalCertUrl("https://api.paypal.com/v1/notifications/certs/CERT-1").host).toBe("api.paypal.com");
    expect(assertPaypalCertUrl("https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1").host).toBe("api.sandbox.paypal.com");
    for (const url of [
      "http://api.paypal.com/cert",
      "https://paypal.com.evil.example/cert",
      "https://evilpaypal.com/cert",
      "not a url",
    ]) {
      expect(() => assertPaypalCertUrl(url)).toThrow(PaypalSignatureError);
    }
  });
});

describe("chat history", () => {
  it("drops leading assistant turns and merges consecutive roles", () => {
    expect(
      historyTurns([
        { role: "assistant", content: "orphan" },
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
        { role: "assistant", content: "c" },
        { role: "user", content: "  " },
        { role: "user", content: "d" },
      ]),
    ).toEqual([
      { role: "user", text: "a" },
      { role: "assistant", text: "b\n\nc", toolCalls: [] },
      { role: "user", text: "d" },
    ]);
  });
});

describe("money labels", () => {
  it("uses KSh for Kenyan shillings and standard symbols elsewhere", () => {
    expect(compactMoney(380_800, "KES")).toBe("KSh 380.8K");
    expect(compactMoney(-2_500, "KES")).toBe("-KSh 2,500");
    expect(compactMoney(12_345, "USD")).toBe("$12.3K");
    expect(fullMoney(32_214.4, "KES")).toBe("KSh 32,214");
    expect(fullMoney(9_127, "USD")).toBe("$9,127");
  });
});

import { and, eq, gt, lt, or, isNull } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../../db/client.js";
import { mpesaRequests } from "../../db/schema.js";
import { processOnce } from "../../ledger/inbox.js";
import type { MpesaClient } from "./client.js";
import { parseStkCallback, settleStkRequest, type StkOutcome } from "./billing.js";
import { normalizeKenyanPhone, wholeShillings } from "./format.js";

export class DuplicateRequestError extends Error {}

const STK_CALLBACK_PATH = (token: string) => `/webhooks/mpesa/${token}/stk`;

export class MpesaGateway {
  constructor(
    private readonly db: Db,
    readonly client: MpesaClient,
    readonly callbacks: { token: string; allowedIps: readonly string[] },
    private readonly currency: () => string,
    private readonly log: FastifyBaseLogger,
  ) {}

  async requestPayment(input: {
    customerId: string;
    subscriptionId?: string | null;
    phone: string;
    amountMinor: number;
    reference: string;
    description: string;
    purpose: "checkout" | "renewal" | "collection";
  }) {
    const phone = normalizeKenyanPhone(input.phone);
    const amount = wholeShillings(input.amountMinor);
    if (input.subscriptionId) {
      const [recent] = await this.db
        .select({ id: mpesaRequests.id })
        .from(mpesaRequests)
        .where(
          and(
            eq(mpesaRequests.subscriptionId, input.subscriptionId),
            eq(mpesaRequests.status, "pending"),
            gt(mpesaRequests.createdAt, new Date(Date.now() - 2 * 60_000)),
          ),
        )
        .limit(1);
      if (recent) throw new DuplicateRequestError("A payment request for this subscription is already waiting on the phone");
    }

    const response = await this.client.stkPush({
      phone,
      amount,
      reference: input.reference,
      description: input.description,
      callbackPath: STK_CALLBACK_PATH(this.callbacks.token),
    });
    const [request] = await this.db
      .insert(mpesaRequests)
      .values({
        checkoutRequestId: response.CheckoutRequestID,
        merchantRequestId: response.MerchantRequestID,
        phone,
        amount,
        accountReference: input.reference,
        customerId: input.customerId,
        subscriptionId: input.subscriptionId ?? null,
        purpose: input.purpose,
      })
      .returning();
    return { request: request!, customerMessage: response.CustomerMessage ?? response.ResponseDescription };
  }

  async handleStkCallback(body: unknown): Promise<"processed" | "ignored" | "duplicate" | "failed" | "deferred"> {
    const callback = parseStkCallback(body);
    let outcome: StkOutcome;
    if (callback.resultCode === "0") {
      const confirmation = await this.client.stkQuery(callback.checkoutRequestId);
      if (confirmation.state === "pending") return "deferred";
      if (confirmation.state !== "succeeded") {
        this.log.warn({ checkoutRequestId: callback.checkoutRequestId, confirmation }, "STK callback success not confirmed by query");
      }
      outcome = {
        state: confirmation.state,
        resultCode: confirmation.resultCode,
        resultDesc: confirmation.state === "succeeded" ? callback.resultDesc : confirmation.resultDesc,
        receiptNumber: callback.receiptNumber,
        amount: callback.amount,
        paidAt: callback.transactionDate,
      };
    } else {
      const state = callback.resultCode === "1032" ? "canceled" : callback.resultCode === "1037" ? "timeout" : "failed";
      outcome = { state, resultCode: callback.resultCode, resultDesc: callback.resultDesc };
    }

    const { result, error } = await processOnce(
      this.db,
      { provider: "mpesa", eventId: `stk:${callback.checkoutRequestId}`, type: "stk_callback", payload: body },
      async (tx) => {
        const { settled } = await settleStkRequest(tx, callback.checkoutRequestId, outcome, this.currency());
        return settled ? "processed" : "ignored";
      },
    );
    if (error) this.log.error({ err: error, checkoutRequestId: callback.checkoutRequestId }, "STK callback failed");
    return result;
  }

  async reconcilePending(now = new Date(), timeoutMinutes = 15): Promise<{ checked: number; settled: number }> {
    const pending = await this.db
      .select()
      .from(mpesaRequests)
      .where(
        and(
          eq(mpesaRequests.status, "pending"),
          lt(mpesaRequests.createdAt, new Date(now.getTime() - 60_000)),
          or(isNull(mpesaRequests.lastCheckedAt), lt(mpesaRequests.lastCheckedAt, new Date(now.getTime() - 45_000))),
        ),
      )
      .limit(50);

    let settled = 0;
    for (const request of pending) {
      try {
        const result = await this.client.stkQuery(request.checkoutRequestId);
        const expired = now.getTime() - request.createdAt.getTime() > timeoutMinutes * 60_000;
        if (result.state === "pending" && !expired) {
          await this.db.update(mpesaRequests).set({ lastCheckedAt: now }).where(eq(mpesaRequests.id, request.id));
          continue;
        }
        const outcome: StkOutcome =
          result.state === "pending"
            ? { state: "timeout", resultCode: null, resultDesc: "No final result from M-Pesa" }
            : { state: result.state, resultCode: result.resultCode, resultDesc: result.resultDesc, paidAt: now };
        const done = await this.db.transaction((tx) =>
          settleStkRequest(tx, request.checkoutRequestId, outcome, this.currency()),
        );
        if (done.settled) settled++;
      } catch (error) {
        this.log.warn({ err: error, checkoutRequestId: request.checkoutRequestId }, "STK reconciliation failed");
      }
    }
    return { checked: pending.length, settled };
  }
}

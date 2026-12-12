import { constants, publicEncrypt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { HttpError, requestJson } from "../http.js";
import { accountReference, darajaTimestamp, stkPassword, transactionDesc } from "./format.js";

const BASE_URLS = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
} as const;

export interface MpesaConfig {
  environment: keyof typeof BASE_URLS;
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  transactionType: "CustomerPayBillOnline" | "CustomerBuyGoodsOnline";
  partyB?: string;
  callbackBaseUrl: string;
  initiatorName?: string;
  initiatorPassword?: string;
  certPath?: string;
  certificate?: string;
}

export interface StkPushResponse {
  MerchantRequestID: string;
  CheckoutRequestID: string;
  ResponseCode: string;
  ResponseDescription: string;
  CustomerMessage?: string;
}

export interface StkQueryResult {
  state: "succeeded" | "failed" | "canceled" | "timeout" | "pending";
  resultCode: string | null;
  resultDesc: string | null;
}

export class MpesaApiError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

export function stkResultState(code: string | number | null | undefined): StkQueryResult["state"] {
  switch (String(code)) {
    case "0":
      return "succeeded";
    case "1032":
      return "canceled";
    case "1037":
    case "1019":
      return "timeout";
    case "undefined":
    case "null":
      return "pending";
    default:
      return "failed";
  }
}

export class MpesaClient {
  private readonly baseUrl: string;
  private token: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;

  constructor(
    private readonly config: MpesaConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = BASE_URLS[config.environment];
  }

  callbackUrl(path: string): string {
    return `${this.config.callbackBaseUrl.replace(/\/$/, "")}${path}`;
  }

  async verifyCredentials(): Promise<void> {
    this.token = null;
    await this.accessToken();
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    this.tokenRequest ??= (async () => {
      try {
        const credentials = Buffer.from(`${this.config.consumerKey}:${this.config.consumerSecret}`).toString("base64");
        const body = await requestJson<{ access_token: string; expires_in: string | number }>(
          this.fetchImpl,
          `${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
          { method: "GET", headers: { Authorization: `Basic ${credentials}` }, retries: 2 },
        );
        const ttlSeconds = Number(body.expires_in) || 3599;
        this.token = { value: body.access_token, expiresAt: Date.now() + ttlSeconds * 1000 };
        return body.access_token;
      } finally {
        this.tokenRequest = null;
      }
    })();
    return this.tokenRequest;
  }

  private async post<T>(path: string, body: unknown, retries: number): Promise<T> {
    try {
      return await requestJson<T>(this.fetchImpl, `${this.baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        retries,
      });
    } catch (error) {
      if (error instanceof HttpError && error.body && typeof error.body === "object") {
        const details = error.body as { errorCode?: string; errorMessage?: string };
        throw new MpesaApiError(details.errorMessage ?? error.message, details.errorCode ?? null);
      }
      throw error;
    }
  }

  async stkPush(input: {
    phone: string;
    amount: number;
    reference: string;
    description: string;
    callbackPath: string;
  }): Promise<StkPushResponse> {
    const timestamp = darajaTimestamp();
    const response = await this.post<StkPushResponse>(
      "/mpesa/stkpush/v1/processrequest",
      {
        BusinessShortCode: this.config.shortcode,
        Password: stkPassword(this.config.shortcode, this.config.passkey, timestamp),
        Timestamp: timestamp,
        TransactionType: this.config.transactionType,
        Amount: input.amount,
        PartyA: input.phone,
        PartyB: this.config.partyB ?? this.config.shortcode,
        PhoneNumber: input.phone,
        CallBackURL: this.callbackUrl(input.callbackPath),
        AccountReference: accountReference(input.reference),
        TransactionDesc: transactionDesc(input.description),
      },
      0,
    );
    if (String(response.ResponseCode) !== "0") {
      throw new MpesaApiError(response.ResponseDescription, String(response.ResponseCode));
    }
    return response;
  }

  async stkQuery(checkoutRequestId: string): Promise<StkQueryResult> {
    const timestamp = darajaTimestamp();
    try {
      const body = await this.post<{ ResponseCode?: string; ResultCode?: string | number; ResultDesc?: string }>(
        "/mpesa/stkpushquery/v1/query",
        {
          BusinessShortCode: this.config.shortcode,
          Password: stkPassword(this.config.shortcode, this.config.passkey, timestamp),
          Timestamp: timestamp,
          CheckoutRequestID: checkoutRequestId,
        },
        1,
      );
      return {
        state: stkResultState(body.ResultCode),
        resultCode: body.ResultCode == null ? null : String(body.ResultCode),
        resultDesc: body.ResultDesc ?? null,
      };
    } catch (error) {
      if (error instanceof MpesaApiError && error.code?.startsWith("500.001")) {
        return { state: "pending", resultCode: null, resultDesc: error.message };
      }
      throw error;
    }
  }

  registerC2bUrls(input: { confirmationPath: string; validationPath: string; responseType: "Completed" | "Cancelled" }) {
    return this.post<{ ResponseCode?: string; ResponseDescription?: string }>(
      "/mpesa/c2b/v1/registerurl",
      {
        ShortCode: this.config.shortcode,
        ResponseType: input.responseType,
        ConfirmationURL: this.callbackUrl(input.confirmationPath),
        ValidationURL: this.callbackUrl(input.validationPath),
      },
      0,
    );
  }

  async b2cPayment(input: {
    phone: string;
    amount: number;
    remarks: string;
    occasion: string;
    resultPath: string;
    timeoutPath: string;
  }): Promise<{ ConversationID: string; OriginatorConversationID: string; ResponseCode: string; ResponseDescription: string }> {
    if (!this.config.initiatorName) throw new Error("MPESA_INITIATOR_NAME is required for B2C payments");
    const response = await this.post<{
      ConversationID: string;
      OriginatorConversationID: string;
      ResponseCode: string;
      ResponseDescription: string;
    }>(
      "/mpesa/b2c/v1/paymentrequest",
      {
        InitiatorName: this.config.initiatorName,
        SecurityCredential: await this.securityCredential(),
        CommandID: "BusinessPayment",
        Amount: input.amount,
        PartyA: this.config.shortcode,
        PartyB: input.phone,
        Remarks: input.remarks.slice(0, 100),
        QueueTimeOutURL: this.callbackUrl(input.timeoutPath),
        ResultURL: this.callbackUrl(input.resultPath),
        Occasion: input.occasion.slice(0, 100),
      },
      0,
    );
    if (String(response.ResponseCode) !== "0") {
      throw new MpesaApiError(response.ResponseDescription, String(response.ResponseCode));
    }
    return response;
  }

  private async securityCredential(): Promise<string> {
    if (!this.config.initiatorPassword || !(this.config.certificate || this.config.certPath)) {
      throw new Error("An initiator password and the Safaricom certificate are required for B2C payments");
    }
    const certificate = this.config.certificate ?? (await readFile(this.config.certPath!, "utf8"));
    return publicEncrypt(
      { key: certificate, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(this.config.initiatorPassword),
    ).toString("base64");
  }
}

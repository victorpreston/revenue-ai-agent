import { createVerify, X509Certificate, type KeyObject } from "node:crypto";
import { crc32 } from "node:zlib";

export class PaypalSignatureError extends Error {}

export interface PaypalSignatureHeaders {
  transmissionId?: string;
  transmissionTime?: string;
  transmissionSig?: string;
  certUrl?: string;
  authAlgo?: string;
}

export type CertificateFetcher = (url: string) => Promise<KeyObject>;

export function readPaypalHeaders(headers: Record<string, string | string[] | undefined>): PaypalSignatureHeaders {
  const get = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return {
    transmissionId: get("paypal-transmission-id"),
    transmissionTime: get("paypal-transmission-time"),
    transmissionSig: get("paypal-transmission-sig"),
    certUrl: get("paypal-cert-url"),
    authAlgo: get("paypal-auth-algo"),
  };
}

export function assertPaypalCertUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PaypalSignatureError("Invalid PayPal certificate URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !(host === "paypal.com" || host.endsWith(".paypal.com"))) {
    throw new PaypalSignatureError(`Refusing certificate from ${parsed.host}`);
  }
  return parsed;
}

export function signedMessage(transmissionId: string, transmissionTime: string, webhookId: string, rawBody: Buffer) {
  return `${transmissionId}|${transmissionTime}|${webhookId}|${crc32(rawBody)}`;
}

export function createCertificateFetcher(fetchImpl: typeof fetch = fetch): CertificateFetcher {
  const cache = new Map<string, { key: KeyObject; expires: number }>();
  return async (url) => {
    const parsed = assertPaypalCertUrl(url);
    const cached = cache.get(parsed.href);
    if (cached && cached.expires > Date.now()) return cached.key;
    const response = await fetchImpl(parsed.href, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new PaypalSignatureError(`Could not download PayPal certificate (${response.status})`);
    const certificate = new X509Certificate(await response.text());
    const validTo = Date.parse(certificate.validTo);
    if (Number.isFinite(validTo) && validTo < Date.now()) throw new PaypalSignatureError("PayPal certificate has expired");
    cache.set(parsed.href, { key: certificate.publicKey, expires: Math.min(Date.now() + 86_400_000, validTo || Infinity) });
    return certificate.publicKey;
  };
}

export async function verifyPaypalSignature(input: {
  headers: PaypalSignatureHeaders;
  rawBody: Buffer;
  webhookId: string;
  fetchCertificate: CertificateFetcher;
}): Promise<void> {
  const { transmissionId, transmissionTime, transmissionSig, certUrl, authAlgo } = input.headers;
  if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl) {
    throw new PaypalSignatureError("Missing PayPal transmission headers");
  }
  if (authAlgo && authAlgo.toUpperCase() !== "SHA256WITHRSA") {
    throw new PaypalSignatureError(`Unsupported PayPal auth algorithm ${authAlgo}`);
  }
  const publicKey = await input.fetchCertificate(certUrl);
  const verifier = createVerify("RSA-SHA256");
  verifier.update(signedMessage(transmissionId, transmissionTime, input.webhookId, input.rawBody));
  if (!verifier.verify(publicKey, Buffer.from(transmissionSig, "base64"))) {
    throw new PaypalSignatureError("PayPal webhook signature does not match");
  }
}

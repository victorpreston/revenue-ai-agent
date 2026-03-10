import { loadEnv } from "../config/env.js";
import { MpesaClient } from "../providers/mpesa/client.js";

const env = loadEnv();
if (!env.MPESA_CONSUMER_KEY || !env.MPESA_CONSUMER_SECRET || !env.MPESA_SHORTCODE || !env.MPESA_PASSKEY || !env.MPESA_CALLBACK_TOKEN) {
  throw new Error("M-Pesa is not configured");
}
const client = new MpesaClient({
  environment: env.MPESA_ENVIRONMENT,
  consumerKey: env.MPESA_CONSUMER_KEY,
  consumerSecret: env.MPESA_CONSUMER_SECRET,
  shortcode: env.MPESA_SHORTCODE,
  passkey: env.MPESA_PASSKEY,
  transactionType: env.MPESA_TRANSACTION_TYPE,
  callbackBaseUrl: env.PUBLIC_BASE_URL,
});
const token = env.MPESA_CALLBACK_TOKEN;
const response = await client.registerC2bUrls({
  confirmationPath: `/webhooks/mpesa/${token}/c2b/confirmation`,
  validationPath: `/webhooks/mpesa/${token}/c2b/validation`,
  responseType: "Completed",
});
console.log(response);

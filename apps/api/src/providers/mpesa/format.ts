export class InvalidPhoneError extends Error {}

export function normalizeKenyanPhone(input: string): string {
  const digits = input.replace(/[\s\-()]/g, "").replace(/^\+/, "");
  let national: string | null = null;
  if (/^254[17]\d{8}$/.test(digits)) national = digits.slice(3);
  else if (/^0[17]\d{8}$/.test(digits)) national = digits.slice(1);
  else if (/^[17]\d{8}$/.test(digits)) national = digits;
  if (!national) throw new InvalidPhoneError(`${input} is not a valid Kenyan mobile number`);
  return `254${national}`;
}

export function darajaTimestamp(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

export function parseDarajaTimestamp(value: string | number): Date {
  const text = String(value);
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text);
  if (!match) throw new Error(`Invalid Daraja timestamp ${text}`);
  const [, year, month, day, hour, minute, second] = match;
  return new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+03:00`);
}

export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

export function accountReference(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  if (!cleaned) throw new Error("Account reference must contain letters or digits");
  return cleaned;
}

export function transactionDesc(value: string): string {
  return value.replace(/[^A-Za-z0-9 ]/g, "").trim().slice(0, 13) || "Payment";
}

export function wholeShillings(amountMinor: number): number {
  if (amountMinor % 100 !== 0) throw new Error("M-Pesa only accepts whole shilling amounts");
  const amount = amountMinor / 100;
  if (amount < 1) throw new Error("M-Pesa amount must be at least KES 1");
  return amount;
}

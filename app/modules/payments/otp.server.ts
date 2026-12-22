import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { env } from "../../env.server";
import { log } from "../observability/log.server";

// One-time codes for Cash on Delivery: the buyer types the code they received on their phone, which proves
// the number is theirs and is the explicit purchase authorisation for a COD order.
//
// Providers (SMS_PROVIDER): twilio, msg91. Both follow the providers' public REST docs but were NOT tested
// with a real account yet (no account approved on 2026-12-21). Indian numbers also need a DLT-registered
// sender and template. "test" mode (the code is returned to the buyer surface) is allowed on development stores only.

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_SENDS = 3;

export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function codeHash(checkoutId: string, code: string): string {
  return createHmac("sha256", env().APP_HASH_SECRET).update(`otp:${checkoutId}:${code}`).digest("hex");
}

export function codeMatches(checkoutId: string, code: string, storedHash: string | null): boolean {
  if (!storedHash || !/^\d{6}$/.test(code)) return false;
  const a = Buffer.from(codeHash(checkoutId, code));
  const b = Buffer.from(storedHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SmsSender {
  name: string;
  /** phoneDigits = country code + number, digits only (919876543210). */
  send(phoneDigits: string, code: string, text: string): Promise<void>;
  /** Free text, for example a link to confirm a COD order. Missing when the provider only sends OTP templates (MSG91). */
  sendText?(phoneDigits: string, text: string): Promise<void>;
}

export class SmsNotConfigured extends Error {}

const TIMEOUT_MS = 10000;

async function post(url: string, init: RequestInit) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new Error(`SMS provider HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

const twilio: SmsSender = {
  name: "twilio",
  async send(phoneDigits, _code, text) {
    const e = env();
    if (!e.TWILIO_ACCOUNT_SID || !e.TWILIO_AUTH_TOKEN || !e.TWILIO_FROM) throw new SmsNotConfigured("Twilio settings are missing");
    const auth = Buffer.from(`${e.TWILIO_ACCOUNT_SID}:${e.TWILIO_AUTH_TOKEN}`).toString("base64");
    await post(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(e.TWILIO_ACCOUNT_SID)}/Messages.json`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: `+${phoneDigits}`, From: e.TWILIO_FROM, Body: text }).toString(),
    });
  },
  async sendText(phoneDigits, text) {
    await twilio.send(phoneDigits, "", text);
  },
};

const msg91: SmsSender = {
  name: "msg91",
  async send(phoneDigits, code) {
    const e = env();
    if (!e.MSG91_AUTH_KEY || !e.MSG91_TEMPLATE_ID) throw new SmsNotConfigured("MSG91 settings are missing");
    // MSG91 "Send OTP" API v5: the DLT template holds the text; the code fills its ##OTP## variable.
    const url = new URL("https://control.msg91.com/api/v5/otp");
    url.searchParams.set("template_id", e.MSG91_TEMPLATE_ID);
    url.searchParams.set("mobile", phoneDigits);
    url.searchParams.set("otp", code);
    url.searchParams.set("otp_expiry", String(OTP_TTL_MS / 60000));
    await post(url.toString(), { method: "POST", headers: { authkey: e.MSG91_AUTH_KEY, "Content-Type": "application/json" }, body: "{}" });
  },
};

export function smsSender(): SmsSender | null {
  switch (env().SMS_PROVIDER) {
    case "twilio":
      return twilio;
    case "msg91":
      return msg91;
    default:
      return null;
  }
}

export type OtpDelivery = { mode: "sms"; provider: string } | { mode: "test"; code: string };

/**
 * Sends the code. `test` mode only when the merchant chose it AND the store is a development store.
 * Throws SmsNotConfigured when neither works (COD is then not offered).
 */
export async function deliverCode(opts: {
  merchantOtpMode: string;
  isDevStore: boolean;
  phoneDigits: string;
  code: string;
  storeName: string;
  totalText: string;
}): Promise<OtpDelivery> {
  if (opts.merchantOtpMode === "test") {
    if (!opts.isDevStore) throw new SmsNotConfigured("Test codes are only allowed on development stores");
    return { mode: "test", code: opts.code };
  }
  const sender = smsSender();
  if (!sender) throw new SmsNotConfigured("No SMS provider is set up");
  const text = `${opts.code} is your code to confirm your Cash on Delivery order of ${opts.totalText} at ${opts.storeName}. It expires in 10 minutes. Do not share it.`;
  try {
    await sender.send(opts.phoneDigits, opts.code, text);
  } catch (err) {
    log.error("OTP SMS failed", err, { provider: sender.name });
    throw err;
  }
  return { mode: "sms", provider: sender.name };
}

/**
 * What the buyer surface (AI assistant, store chat, API) is told after a code was sent. The code is never in it, not
 * even in "test" mode: an AI that saw the code could place the order without the buyer. In test mode the store owner
 * reads the code in the app admin (Carts and orders) and types it in the chat, like a buyer reading the SMS.
 */
export function codOtpPrompt(delivery: OtpDelivery, phoneMasked: string) {
  return {
    otp: { required: true, sent_to: phoneMasked, expires_in_minutes: OTP_TTL_MS / 60000 },
    next_step:
      delivery.mode === "test"
        ? "DEVELOPMENT STORE: no SMS is sent; the store owner sees the code in the Miracle AI Commerce app in Shopify admin " +
          "(Carts and orders). Ask the buyer to type the 6-digit code, then call confirm_checkout with it. Never guess or invent a code."
        : "Ask the buyer for the 6-digit code sent to their phone, then call confirm_checkout with it. Never guess or invent a code.",
  };
}

export function codAvailableFor(merchantOtpMode: string, isDevStore: boolean): boolean {
  if (merchantOtpMode === "test") return isDevStore;
  return smsSender() !== null;
}

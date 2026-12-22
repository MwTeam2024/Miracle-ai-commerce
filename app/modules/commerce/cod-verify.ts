import { createHash } from "node:crypto";
import { doc, esc } from "../protocols/link/aipage";

// Pure parts of the COD confirmation (no database): order checks, tags, token hashing, the buyer's page.
// Server side: cod-verify.server.ts.

/** Tags on the Shopify order, so the merchant sees the state in Shopify admin and can filter by it. */
export const COD_TAGS = {
  pending: "COD: awaiting confirmation",
  confirmed: "COD: confirmed",
  declined: "COD: cancelled by buyer",
  expired: "COD: not confirmed",
  noPhone: "COD: no mobile number",
} as const;

/** Shopify's manual payment method "Cash on Delivery (COD)" and similar names. */
export function isCodGateway(
  names: (string | null | undefined)[] | null | undefined,
): boolean {
  return (names ?? []).some((n) =>
    /cash\s*on\s*delivery|\bcod\b/i.test(String(n ?? "")),
  );
}

export const tokenHash = (token: string) =>
  createHash("sha256").update(`cod-link:${token}`).digest("hex");

/** Link tokens are 32 base64url characters (24 random bytes). */
export const isTokenShape = (token: string) =>
  /^[A-Za-z0-9_-]{32}$/.test(token);

export function codSmsText(i: {
  storeName: string;
  orderName: string;
  totalText: string;
  link: string;
  hours: number;
}) {
  return `${i.storeName}: please confirm your Cash on Delivery order ${i.orderName} (${i.totalText}) within ${i.hours} hours: ${i.link} . Not your order? Open the link and cancel it.`;
}

export type CodPageInput = {
  storeName: string;
  orderName: string;
  totalText: string;
  items: { title: string; quantity: number }[];
  phoneMasked: string | null;
  status:
    "PENDING" | "CONFIRMED" | "DECLINED" | "EXPIRED" | "NO_PHONE" | "FAILED";
  actionUrl: string;
  notice?: string;
};

export function codPageHtml(i: CodPageInput): string {
  const items = i.items.length
    ? `<ul>${i.items.map((it) => `<li>${esc(it.title)} × ${esc(it.quantity)}</li>`).join("")}</ul>`
    : "";
  const summary = `<div class="guide"><h3>Order ${esc(i.orderName)} · ${esc(i.totalText)}</h3>${items}
<p class="muted">Pay in cash when it is delivered${i.phoneMasked ? `. Mobile: ${esc(i.phoneMasked)}` : ""}.</p></div>`;
  const notice = i.notice ? `<p class="error">${esc(i.notice)}</p>` : "";

  if (i.status === "PENDING") {
    return doc(
      `Confirm your order at ${i.storeName}`,
      `<h1>Confirm your Cash on Delivery order</h1>${notice}${summary}
<form method="post" action="${esc(i.actionUrl)}"><input type="hidden" name="decision" value="confirm">
<button class="btn" type="submit">Yes, confirm my order</button></form>
<form method="post" action="${esc(i.actionUrl)}" style="margin-top:8px"><input type="hidden" name="decision" value="decline">
<button class="btn" type="submit" style="background:#57606a">No, cancel this order</button></form>
<p class="muted">${esc(i.storeName)} ships the order only after you confirm.</p>`,
    );
  }
  const done: Record<
    Exclude<CodPageInput["status"], "PENDING">,
    [string, string]
  > = {
    CONFIRMED: [
      "Order confirmed",
      `Thank you. ${i.storeName} will ship order ${i.orderName}. Keep ${i.totalText} ready for the delivery.`,
    ],
    DECLINED: [
      "Order cancelled",
      `You cancelled order ${i.orderName}. ${i.storeName} has been told.`,
    ],
    EXPIRED: [
      "Link expired",
      `This link has expired. Please contact ${i.storeName} about order ${i.orderName}.`,
    ],
    NO_PHONE: [
      "Nothing to confirm",
      `Please contact ${i.storeName} about order ${i.orderName}.`,
    ],
    FAILED: [
      "Nothing to confirm",
      `Please contact ${i.storeName} about order ${i.orderName}.`,
    ],
  };
  const [title, message] = done[i.status];
  return doc(
    title,
    `<h1>${esc(title)}</h1>${notice}<p>${esc(message)}</p>${summary}`,
  );
}

import { createHmac, timingSafeEqual } from "node:crypto";

// Cash on Delivery started in an outside AI app (MCP). The assistant can never place the order itself. The buyer does:
//   development stores: "Place order" on the card in the chat. The card gets a tap token in the tool result's _meta,
//     which the host gives to the card and hides from the model; the card sends it to place_cod_order. The order is
//     tagged UNCONFIRMED_TAG, because a tap does not prove the phone number: the store calls before it ships.
//   every store: our page (routes/ai.$shop_.confirm.tsx), where the buyer types the 6-digit code, never in the chat.
// The token stops the assistant, not a script that talks to our MCP server directly; those meet the phone and store
// limits of create_checkout.

export const TAP_META = "miracle/cod";
export const UNCONFIRMED_TAG = "COD: Unconfirmed";

export function codConfirmUrl(appUrl: string, shopDomain: string, checkoutId: string): string {
  return `${appUrl}/ai/${shopDomain}/confirm?checkout=${encodeURIComponent(checkoutId)}`;
}

/** Bound to the checkout and its current code hash, which is cleared when the order is placed: works once. */
export function tapToken(secret: string, checkoutId: string, otpHash: string): string {
  return createHmac("sha256", secret).update(`tap:${checkoutId}:${otpHash}`).digest("base64url");
}

export function tapTokenMatches(secret: string, checkoutId: string, otpHash: string | null, given: string): boolean {
  if (!otpHash) return false;
  const a = Buffer.from(tapToken(secret, checkoutId, otpHash));
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function codConfirmPrompt(confirmUrl: string, cardButton: boolean) {
  const page =
    "give the buyer confirm_url as a link. They type the 6-digit code on that page (it also sends a new code) and place the order there. " +
    "Never ask for the code in the chat and never send it to a tool. ";
  return {
    confirm_url: confirmUrl,
    next_step:
      (cardButton
        ? "The card shows the buyer a \"Place order\" button. Ask them to check the details and tap it; you cannot place the order, and a yes in the chat is not enough. " +
          `Only if they see no card or the button fails: ${page}`
        : `G${page.slice(1)}`) + "When the buyer says they are done, call confirm_checkout with only checkout_id to read the order number.",
  };
}

import type { CheckoutView } from "../../commerce/checkout.server";
import type { MerchantWithSettings } from "../../merchants/access.server";
import { executeTool } from "../../tools/registry.server";
import type { ToolContext, ToolResult } from "../../tools/types";
import type { CodFields } from "./cod-page";

// The steps behind the Cash on Delivery page of a Buy link (cod-page.ts). Everything goes through the same tools as
// our MCP server, with channel LINK: address checks, live price, phone and store limits, the code by SMS (at most 3
// sends, 5 tries), and the order in Shopify only after the right code.

export type CodStep =
  | { ok: true; view: CheckoutView }
  | { ok: false; code: string; message: string };

const CHECKOUT_ID = /^chk_[A-Za-z0-9_-]{10,40}$/;

export const isCheckoutId = (v: unknown): v is string =>
  typeof v === "string" && CHECKOUT_ID.test(v);

function contextOf(m: MerchantWithSettings, ip: string): ToolContext {
  return {
    surface: "own_mcp",
    channel: "LINK",
    merchantId: m.id,
    ip,
    actor: "ai-page-cod",
  };
}

function failed(r: Extract<ToolResult, { ok: false }>): CodStep {
  const message =
    r.error.code === "INVALID_INPUT"
      ? "Please check the details and try again."
      : r.error.message;
  return { ok: false, code: r.error.code, message };
}

/** "Send code": a cart for the item, then a Cash on Delivery checkout, which sends the code to the buyer's mobile. */
export async function startCodOrder(
  m: MerchantWithSettings,
  variantId: string,
  qty: number,
  f: CodFields,
  ip: string,
): Promise<CodStep> {
  const ctx = contextOf(m, ip);
  const cart = await executeTool(
    "create_cart",
    { lines: [{ variant_id: variantId, quantity: qty }] },
    ctx,
  );
  if (!cart.ok) return failed(cart);
  const cartId = (cart.data as { carts?: { cart_id?: string }[] } | null)
    ?.carts?.[0]?.cart_id;
  if (!cartId)
    return {
      ok: false,
      code: "ERROR",
      message: "The cart could not be created. Please try again.",
    };

  const checkout = await executeTool(
    "create_checkout",
    {
      cart_id: cartId,
      payment_method: "cod",
      buyer_confirmed: true, // the buyer saw the item, price and details on the page and pressed "Send code"
      cod_details: {
        name: f.name,
        phone: f.phone,
        address: f.address,
        city: f.city,
        state: f.state,
        pincode: f.pin,
        email: f.email || undefined,
      },
    },
    ctx,
  );
  return checkout.ok
    ? { ok: true, view: checkout.data as CheckoutView }
    : failed(checkout);
}

/** "Place order" (code), "Send a new code" (resend), or just the current state (neither). */
export async function codCheckoutStep(
  m: MerchantWithSettings,
  checkoutId: string,
  action: { code?: string; resend?: boolean },
  ip: string,
): Promise<CodStep> {
  const args: Record<string, unknown> = { checkout_id: checkoutId };
  if (action.code !== undefined)
    args.otp = action.code.replace(/\D/g, "").slice(0, 10);
  if (action.resend) args.resend = true;
  const r = await executeTool("confirm_checkout", args, contextOf(m, ip));
  if (!r.ok) return failed(r);
  const view = r.data as CheckoutView;
  if (view.method !== "cod")
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "That order request was not found.",
    };
  return { ok: true, view };
}

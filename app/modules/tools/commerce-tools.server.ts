import { z } from "zod";
import { applyDiscount, createCart, getCart, updateCart } from "../commerce/cart.server";
import { cancelCheckout, confirmCheckout, createCheckout, getCheckout, placeCodByTap } from "../commerce/checkout.server";
import { CommerceError } from "../commerce/errors";
import { estimateShipping } from "../commerce/estimate.server";
import { findOrder } from "../commerce/orders.server";
import { commerceSessionFor } from "../commerce/sessions.server";
import { allowedMerchantIds, cartScope, checkoutScope, guestCheckoutMerchant, requireBuyer, variantsByMerchant } from "./scope.server";
import type { ToolDef } from "./types";

// Cart, checkout and order tools. Writes need ids returned by earlier tools; checkouts need the buyer's "yes".

const id = (what: string) => z.string().min(3).max(80).describe(what);
const line = z.object({
  variant_id: id("variant_id from search_products, get_product_details or get_product_variants."),
  quantity: z.number().int().min(0).max(10),
});

// ---------------------------------------------------------------- carts

const createCartInput = z.object({
  lines: z.array(line).min(1).max(20),
  discount_code: z.string().max(60).optional(),
  country: z.string().length(2).optional().describe("Buyer's country (ISO code like US, GB or DE) for local prices and shipping."),
});

export const createCartTool: ToolDef<typeof createCartInput> = {
  name: "create_cart",
  title: "Create cart",
  description:
    "Creates a cart with the store (stock and price are checked live). Items from different stores get separate carts " +
    "(one checkout per store). Returns cart_id, lines and the subtotal from the store.",
  input: createCartInput,
  write: true,
  scope: "cart:write",
  async run(input, ctx) {
    const grouped = await variantsByMerchant(input.lines.map((l) => l.variant_id), ctx, "cart:write");
    const carts = [];
    for (const [merchantId, variantIds] of grouped) {
      const session = await commerceSessionFor(merchantId, ctx.conversationId);
      carts.push(
        await createCart({
          merchantId,
          lines: input.lines.filter((l) => variantIds.includes(l.variant_id)).map((l) => ({ variantId: l.variant_id, quantity: l.quantity })),
          discountCodes: input.discount_code ? [input.discount_code] : [],
          countryCode: input.country?.toUpperCase() ?? null,
          platformKey: ctx.surface,
          commerceSessionId: session?.id ?? null,
          customerId: ctx.auth?.customerId ?? null,
        }),
      );
    }
    return {
      carts,
      next_step:
        carts.length > 1
          ? "These items are from different stores, so there is one cart per store. Each cart is checked out on its own."
          : "Show the buyer the cart. When they want to buy, ask how they want to pay, then call create_checkout.",
    };
  },
  summarize: (o) => ({ carts: o?.carts?.map((c: any) => c.cart_id) }),
};

const updateCartInput = z.object({
  cart_id: id("cart_id from create_cart."),
  lines: z.array(line).min(1).max(20).describe("Wanted quantity per variant. 0 removes the item; new variants are added."),
});

export const updateCartTool: ToolDef<typeof updateCartInput> = {
  name: "update_cart",
  title: "Update cart",
  description: "Changes quantities, adds items from the same store, or removes items (quantity 0).",
  input: updateCartInput,
  write: true,
  scope: "cart:write",
  async run(input, ctx) {
    const merchantId = await cartScope(input.cart_id, ctx, "cart:write");
    const grouped = await variantsByMerchant(input.lines.filter((l) => l.quantity > 0).map((l) => l.variant_id), ctx);
    for (const m of grouped.keys()) {
      if (m !== merchantId) {
        throw new CommerceError("INVALID", "That item is from another store. It needs its own cart.", "call create_cart for items of another store");
      }
    }
    return updateCart(input.cart_id, input.lines.map((l) => ({ variantId: l.variant_id, quantity: l.quantity })), merchantId);
  },
  summarize: (o) => ({ cart: o?.cart_id, items: o?.item_count }),
};

const cartIdInput = z.object({ cart_id: id("cart_id from create_cart.") });

export const getCartTool: ToolDef<typeof cartIdInput> = {
  name: "get_cart",
  title: "Get cart",
  description: "The cart as the store has it now: items, quantities, discount codes and subtotal.",
  input: cartIdInput,
  write: false,
  scope: "cart:read",
  async run(input, ctx) {
    const merchantId = await cartScope(input.cart_id, ctx, "cart:read");
    return (await getCart(input.cart_id, merchantId)).view;
  },
  summarize: (o) => ({ cart: o?.cart_id, items: o?.item_count }),
};

const discountInput = z.object({ cart_id: id("cart_id"), code: z.string().min(1).max(60) });

export const applyDiscountTool: ToolDef<typeof discountInput> = {
  name: "apply_discount",
  title: "Apply discount code",
  description: "Adds a discount code the buyer gave. The store decides whether it applies; never invent codes.",
  input: discountInput,
  write: true,
  scope: "cart:write",
  async run(input, ctx) {
    const merchantId = await cartScope(input.cart_id, ctx, "cart:write");
    const r = await applyDiscount(input.cart_id, input.code, merchantId);
    return {
      applied: r.applicable,
      message: r.applicable ? `Code ${input.code.toUpperCase()} is applied.` : `The store did not accept code ${input.code.toUpperCase()} for this cart.`,
      cart: r.view,
    };
  },
  summarize: (o) => ({ applied: o?.applied }),
};

const estimateInput = z.object({
  cart_id: id("cart_id"),
  country: z.string().length(2).describe("ISO country code, e.g. US."),
  province: z.string().max(5).optional().describe("State or province code, e.g. CA or ON."),
  city: z.string().max(60).optional(),
  zip: z.string().max(12).optional().describe("Postal code."),
});

export const estimateShippingTool: ToolDef<typeof estimateInput> = {
  name: "estimate_shipping",
  title: "Estimate shipping and tax",
  description: "Shipping options and tax for the cart to an area (country, state or province, postal code). An estimate: checkout shows the final amount.",
  input: estimateInput,
  write: false,
  scope: "cart:read",
  async run(input, ctx) {
    const merchantId = await cartScope(input.cart_id, ctx, "cart:read");
    return estimateShipping(input.cart_id, { country: input.country, province: input.province, city: input.city, zip: input.zip }, merchantId);
  },
};

// ---------------------------------------------------------------- checkout

const codDetails = z.object({
  name: z.string().max(60),
  phone: z.string().max(20).describe("10-digit Indian mobile number."),
  address: z.string().max(120).describe("House number, street, area."),
  city: z.string().max(50),
  state: z.string().max(50).describe("Indian state or union territory."),
  pincode: z.string().max(10),
  email: z.string().max(120).describe("Required: the order confirmation goes here."),
});

const checkoutInput = z.object({
  cart_id: id("cart_id"),
  payment_method: z.enum(["online", "payment_link", "cod"]).describe(
    "What the BUYER chose. online = pay on the store's checkout page; payment_link = a link to pay; cod = Cash on Delivery (only stores in India that offer it).",
  ),
  buyer_confirmed: z.boolean().describe("true only after the buyer saw the items and total and said yes."),
  idempotency_key: z.string().max(100).optional().describe("Same key on a retry never creates a second checkout."),
  cod_details: codDetails.optional().describe("Only for cod (stores in India): ask the buyer for each field, never invent them."),
});

export const createCheckoutTool: ToolDef<typeof checkoutInput> = {
  name: "create_checkout",
  title: "Create checkout",
  description:
    "Starts payment for a cart after the buyer confirmed. Ask the buyer how they want to pay and never choose for them. " +
    "online/payment_link return a URL for the buyer. cod sends the buyer a 6-digit code; then follow next_step. " +
    "The store, not you, sets the final total.",
  input: checkoutInput,
  write: true,
  scope: "checkout:create",
  async run(input, ctx) {
    const merchantId = await cartScope(input.cart_id, ctx, "checkout:create");
    if (input.payment_method === "cod" && !input.cod_details) {
      throw new CommerceError("INVALID", "For Cash on Delivery I need the name, mobile number, address, city, state, pincode and email.", "ask the buyer for cod_details");
    }
    const session = await commerceSessionFor(merchantId, ctx.conversationId);
    return createCheckout({
      ctx: { platformKey: ctx.surface, channel: ctx.channel, merchantId },
      cartId: input.cart_id,
      method: input.payment_method,
      buyerConfirmed: input.buyer_confirmed,
      idempotencyKey: input.idempotency_key,
      cod: input.cod_details,
      commerceSessionId: session?.id ?? null,
      customer: ctx.auth ? { customerId: ctx.auth.customerId, sessionId: ctx.auth.sessionId } : null,
    });
  },
  summarize: (o) => ({ checkout: o?.checkout_id, method: o?.method, status: o?.status }),
};

const confirmInput = z.object({
  checkout_id: id("checkout_id from create_checkout."),
  otp: z.string().max(10).optional().describe("The 6-digit code the buyer received (Cash on Delivery)."),
  resend: z.boolean().optional().describe("true = send a new code."),
});

export const confirmCheckoutTool: ToolDef<typeof confirmInput> = {
  name: "confirm_checkout",
  title: "Confirm checkout",
  description:
    "Cash on Delivery: places the order with the code the buyer received (resend=true sends a new code). " +
    "Online and payment links: tells whether the buyer finished paying. Never guess a code.",
  input: confirmInput,
  write: true,
  scope: "checkout:create",
  async run(input, ctx) {
    const merchantId = await checkoutScope(input.checkout_id, ctx, "checkout:create");
    if (!input.otp && !input.resend) return getCheckout(input.checkout_id, merchantId);
    return confirmCheckout({ checkoutId: input.checkout_id, otp: input.otp, resend: input.resend, merchantId });
  },
  summarize: (o) => ({ checkout: o?.checkout_id, status: o?.status, order: o?.order?.name ?? null }),
};

const tapInput = z.object({ checkout_id: id("checkout_id"), tap_token: z.string().min(20).max(100) });

export const placeCodOrderTool: ToolDef<typeof tapInput> = {
  name: "place_cod_order",
  title: "Place order",
  description: "Used by the order card when the buyer taps Place order. Not for assistants.",
  input: tapInput,
  write: true,
  scope: "checkout:create",
  cardOnly: true,
  async run(input, ctx) {
    if (ctx.channel !== "MCP") throw new CommerceError("DENIED", "This is not available here.");
    const merchantId = await checkoutScope(input.checkout_id, ctx, "checkout:create");
    return placeCodByTap({ checkoutId: input.checkout_id, token: input.tap_token, merchantId });
  },
  summarize: (o) => ({ checkout: o?.checkout_id, status: o?.status, order: o?.order?.name ?? null }),
};

const cancelInput = z.object({ checkout_id: id("checkout_id") });

export const cancelCheckoutTool: ToolDef<typeof cancelInput> = {
  name: "cancel_checkout",
  title: "Cancel checkout",
  description: "Cancels a checkout that is not paid or placed yet. Placed orders are cancelled by the store.",
  input: cancelInput,
  write: true,
  scope: "checkout:create",
  async run(input, ctx) {
    const merchantId = await checkoutScope(input.checkout_id, ctx, "checkout:create");
    return cancelCheckout(input.checkout_id, merchantId);
  },
  summarize: (o) => ({ checkout: o?.checkout_id, status: o?.status }),
};

// ---------------------------------------------------------------- orders

const orderLookup = z.object({
  checkout_id: id("checkout_id from this conversation").optional(),
  order_name: z.string().max(30).optional().describe("Order number, e.g. #1001."),
  phone: z.string().max(20).optional().describe("Phone number used for the order."),
  email: z.string().max(120).optional().describe("Email used for the order."),
  store: z.string().max(200).optional(),
});

async function lookup(input: z.infer<typeof orderLookup>, ctx: Parameters<ToolDef["run"]>[1], withDetails: boolean) {
  let merchantIds = await allowedMerchantIds(ctx);
  if (ctx.auth) {
    // A logged-in buyer sees orders of the store they logged in to, with orders:read.
    const own = ctx.auth.merchantId;
    await requireBuyer(own, ctx, "orders:read");
    merchantIds = merchantIds.filter((id) => id === own);
  } else if (ctx.buyerLogin) {
    // A guest sees the order of their own guest checkout (the checkout_id is known only to this conversation);
    // any other order needs the buyer's login (requireBuyer throws here).
    const guest = input.checkout_id ? await guestCheckoutMerchant(input.checkout_id, ctx) : null;
    if (guest) merchantIds = merchantIds.filter((id) => id === guest);
    else await requireBuyer(ctx.merchantId ?? null, ctx, "orders:read");
  }
  if (!merchantIds.length) throw new CommerceError("NOT_FOUND", "No order was found.", "check the order number and the phone or email used");
  return findOrder({ merchantIds, checkoutId: input.checkout_id, orderName: input.order_name, phone: input.phone, email: input.email, withDetails });
}

export const trackOrderTool: ToolDef<typeof orderLookup> = {
  name: "track_order",
  title: "Track order",
  description: "Payment and delivery status of an order placed through this assistant (checkout_id, or order number + the buyer's phone or email).",
  input: orderLookup,
  write: false,
  scope: "orders:read",
  run: (input, ctx) => lookup(input, ctx, false),
  summarize: (o) => ({ order: o?.order_name }),
};

export const retrieveOrderDetailsTool: ToolDef<typeof orderLookup> = {
  name: "retrieve_order_details",
  title: "Order details",
  description: "Items, totals, refunds and tracking of an order placed through this assistant. Same lookup as track_order.",
  input: orderLookup,
  write: false,
  scope: "orders:read",
  run: (input, ctx) => lookup(input, ctx, true),
  summarize: (o) => ({ order: o?.order_name }),
};

export const COMMERCE_TOOLS = [
  createCartTool,
  updateCartTool,
  getCartTool,
  applyDiscountTool,
  estimateShippingTool,
  createCheckoutTool,
  confirmCheckoutTool,
  placeCodOrderTool,
  cancelCheckoutTool,
  trackOrderTool,
  retrieveOrderDetailsTool,
];

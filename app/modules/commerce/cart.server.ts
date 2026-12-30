import type { Cart, CartItem } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { liveCheckVariants, type LiveVariant } from "../catalog/live.server";
import { formatMoney, toAmount } from "../catalog/money";
import { gidToId, toGid } from "../shopify/gid";
import { storefrontFor, type StorefrontClient } from "../shopify/storefront.server";
import { randomId } from "../security/identity";
import { log } from "../observability/log.server";
import { CommerceError } from "./errors";

// Carts live in Shopify (Storefront API); our row mirrors them for attribution and the dashboard.
// One cart = one merchant. A buyer shopping at two stores gets two carts (spec section 10).

export const MAX_LINES = 20;
export const MAX_QTY = 10;
const CART_TTL_MS = 10 * 24 * 3600 * 1000; // Shopify keeps carts about 10 days
export const CART_ATTRIBUTE = "_miracle_cart";

const CART_FIELDS = `#graphql
  fragment CartFields on Cart {
    id
    checkoutUrl
    totalQuantity
    cost {
      subtotalAmount { amount currencyCode }
      totalAmount { amount currencyCode }
    }
    discountCodes { code applicable }
    lines(first: 100) {
      nodes {
        id
        quantity
        merchandise { ... on ProductVariant { id title product { title } } }
        cost { amountPerQuantity { amount currencyCode } totalAmount { amount currencyCode } }
      }
    }
  }`;

const PAYLOAD = `cart { ...CartFields } userErrors { field message code } warnings { code message }`;

const CART_CREATE = `${CART_FIELDS}
  mutation CartCreate($input: CartInput!) { cartCreate(input: $input) { ${PAYLOAD} } }`;
const CART_LINES_ADD = `${CART_FIELDS}
  mutation CartLinesAdd($cartId: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $cartId, lines: $lines) { ${PAYLOAD} } }`;
const CART_LINES_UPDATE = `${CART_FIELDS}
  mutation CartLinesUpdate($cartId: ID!, $lines: [CartLineUpdateInput!]!) { cartLinesUpdate(cartId: $cartId, lines: $lines) { ${PAYLOAD} } }`;
const CART_LINES_REMOVE = `${CART_FIELDS}
  mutation CartLinesRemove($cartId: ID!, $lineIds: [ID!]!) { cartLinesRemove(cartId: $cartId, lineIds: $lineIds) { ${PAYLOAD} } }`;
const CART_DISCOUNTS = `${CART_FIELDS}
  mutation CartDiscountCodesUpdate($cartId: ID!, $codes: [String!]!) { cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) { ${PAYLOAD} } }`;
const CART_ATTRIBUTES = `${CART_FIELDS}
  mutation CartAttributesUpdate($cartId: ID!, $attributes: [AttributeInput!]!) { cartAttributesUpdate(cartId: $cartId, attributes: $attributes) { ${PAYLOAD} } }`;
const CART_BUYER = `${CART_FIELDS}
  mutation CartBuyerIdentityUpdate($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { ${PAYLOAD} } }`;
const CART_QUERY = `${CART_FIELDS}
  query CartGet($id: ID!) { cart(id: $id) { ...CartFields } }`;

type SfMoney = { amount: string; currencyCode: string };
export type SfCart = {
  id: string;
  checkoutUrl: string;
  totalQuantity: number;
  cost: { subtotalAmount: SfMoney; totalAmount: SfMoney };
  discountCodes: { code: string; applicable: boolean }[];
  lines: {
    nodes: {
      id: string;
      quantity: number;
      merchandise: { id: string; title: string; product: { title: string } } | null;
      cost: { amountPerQuantity: SfMoney; totalAmount: SfMoney };
    }[];
  };
};

type MutationPayload = { cart: SfCart | null; userErrors: { field?: string[]; message: string; code?: string }[]; warnings?: { code: string; message: string }[] };

function unwrap(what: string, p: MutationPayload | null | undefined): { cart: SfCart; warnings: string[] } {
  const errs = p?.userErrors ?? [];
  if (errs.length) {
    const text = errs.map((e) => e.message).join("; ");
    if (/stock|available|inventory|sold out/i.test(text)) throw new CommerceError("OUT_OF_STOCK", "An item is out of stock.", undefined, { shopify: text });
    if (errs.some((e) => e.code === "INVALID_MERCHANDISE_LINE" || e.code === "MERCHANDISE_NOT_FOUND")) {
      throw new CommerceError("NOT_FOUND", "An item is no longer sold by this store.", undefined, { shopify: text });
    }
    throw new CommerceError("INVALID", "The store could not update the cart.", undefined, { shopify: text, what });
  }
  if (!p?.cart) throw new CommerceError("UNAVAILABLE", "The store could not update the cart right now.", undefined, { what });
  return { cart: p.cart, warnings: (p.warnings ?? []).map((w) => w.message) };
}

// ---------------------------------------------------------------- view

export type CartLineView = {
  line_id: string;
  variant_id: string | null;
  product_title: string;
  variant_title: string;
  quantity: number;
  unit_price: string;
  line_total: string;
  line_total_text: string;
};

export type CartView = {
  cart_id: string;
  store: { id: string; name: string; domain: string };
  status: string;
  currency: string;
  lines: CartLineView[];
  item_count: number;
  discount_codes: { code: string; applicable: boolean }[];
  subtotal: string | null;
  subtotal_text: string;
  total_estimate: string | null;
  total_text: string;
  note: string;
  warnings: string[];
};

async function storeInfo(merchantId: string) {
  const m = await systemDb.merchant.findUniqueOrThrow({
    where: { id: merchantId },
    select: { id: true, name: true, shopDomain: true, primaryDomain: true },
  });
  return { id: m.id, name: m.name, domain: m.primaryDomain ?? m.shopDomain };
}

export async function cartView(cart: Cart & { items: CartItem[] }, warnings: string[] = []): Promise<CartView> {
  const store = await storeInfo(cart.merchantId);
  const lines = cart.items.map((i) => {
    const total = (toAmount(i.unitPrice) ?? 0) * i.quantity;
    return {
      line_id: i.id,
      variant_id: i.variantId,
      product_title: i.titleSnapshot.split(" — ")[0],
      variant_title: i.titleSnapshot.split(" — ")[1] ?? "",
      quantity: i.quantity,
      unit_price: String(i.unitPrice),
      line_total: total.toFixed(2),
      line_total_text: formatMoney(total, cart.currency),
    };
  });
  return {
    cart_id: cart.id,
    store,
    status: cart.status,
    currency: cart.currency,
    lines,
    item_count: lines.reduce((n, l) => n + l.quantity, 0),
    discount_codes: cart.discountCodes.map((code) => ({ code, applicable: true })),
    subtotal: cart.subtotal != null ? String(cart.subtotal) : null,
    subtotal_text: formatMoney(cart.subtotal, cart.currency),
    total_estimate: cart.totalEstimate != null ? String(cart.totalEstimate) : null,
    total_text: formatMoney(cart.totalEstimate, cart.currency),
    note: "Shipping and taxes are added at checkout. Prices come from the store.",
    warnings,
  };
}

// ---------------------------------------------------------------- mirror Shopify cart → our rows

async function saveFromShopify(merchantId: string, cartId: string, sf: SfCart) {
  const db = forMerchant(merchantId);
  const variantGids = sf.lines.nodes.map((l) => l.merchandise?.id).filter((id): id is string => Boolean(id));
  const ours = await db.productVariant.findMany({
    where: { shopifyVariantId: { in: variantGids.map(gidToId) } },
    select: { id: true, shopifyVariantId: true },
  });
  const byShopifyId = new Map(ours.map((v) => [v.shopifyVariantId.toString(), v.id]));

  await db.cartItem.deleteMany({ where: { cartId } });
  for (const l of sf.lines.nodes) {
    if (!l.merchandise) continue;
    const shopifyVariantId = gidToId(l.merchandise.id);
    const variantTitle = l.merchandise.title && l.merchandise.title !== "Default Title" ? ` — ${l.merchandise.title}` : "";
    await db.cartItem.create({
      data: {
        merchantId,
        cartId,
        variantId: byShopifyId.get(shopifyVariantId.toString()) ?? null,
        shopifyVariantId,
        shopifyLineId: l.id,
        quantity: l.quantity,
        unitPrice: l.cost.amountPerQuantity.amount,
        titleSnapshot: `${l.merchandise.product.title}${variantTitle}`.slice(0, 250),
      },
    });
  }
  const applicable = sf.discountCodes.filter((d) => d.applicable).map((d) => d.code);
  return db.cart.update({
    where: { id: cartId },
    data: {
      shopifyCartId: sf.id,
      checkoutUrl: sf.checkoutUrl,
      currency: sf.cost.totalAmount.currencyCode,
      subtotal: sf.cost.subtotalAmount.amount,
      totalEstimate: sf.cost.totalAmount.amount,
      discountCodes: applicable,
    },
    include: { items: true },
  });
}

// ---------------------------------------------------------------- operations

export type LineInput = { variantId: string; quantity: number };

function mergeLines(lines: LineInput[]): LineInput[] {
  const merged = new Map<string, number>();
  for (const l of lines) {
    if (!Number.isInteger(l.quantity) || l.quantity < 0 || l.quantity > MAX_QTY) {
      throw new CommerceError("INVALID", `Quantity must be 1 to ${MAX_QTY}.`, `quantity must be an integer from 1 to ${MAX_QTY} (0 removes a line in update_cart)`);
    }
    merged.set(l.variantId, Math.min(MAX_QTY, (merged.get(l.variantId) ?? 0) + l.quantity));
  }
  if (merged.size > MAX_LINES) throw new CommerceError("LIMIT", `A cart can hold up to ${MAX_LINES} different items.`);
  return [...merged].map(([variantId, quantity]) => ({ variantId, quantity }));
}

/** Live check of the variants to add; throws for unknown, missing or sold-out items. */
async function checkAddable(merchantId: string, variantIds: string[]) {
  const live = await liveCheckVariants(merchantId, variantIds);
  for (const id of variantIds) {
    const v = live.get(id);
    if (!v) throw new CommerceError("NOT_FOUND", "That item is not sold by this store.", "use a variant_id returned by search_products or get_product_details for this store");
    if (v.missing) throw new CommerceError("NOT_FOUND", `${v.productTitle} is no longer available.`);
    if (!v.available) throw new CommerceError("OUT_OF_STOCK", `${v.productTitle}${v.title !== "Default Title" ? ` (${v.title})` : ""} is out of stock.`);
  }
  return live;
}

export async function createCart(opts: {
  merchantId: string;
  lines: LineInput[];
  discountCodes?: string[];
  countryCode?: string | null;
  platformKey?: string;
  commerceSessionId?: string | null;
  /** Logged-in buyer: only they may use the cart. */
  customerId?: string | null;
  storefront?: StorefrontClient;
}) {
  const lines = mergeLines(opts.lines).filter((l) => l.quantity > 0);
  if (!lines.length) throw new CommerceError("INVALID", "Add at least one item.", "send lines with variant_id and quantity >= 1");
  const live = await checkAddable(opts.merchantId, lines.map((l) => l.variantId));
  const warnings = [...live.values()].filter((v) => v.priceChanged).map((v) => `The price of ${v.productTitle} changed to ${formatMoney(v.price, v.currency)}.`);

  const merchant = await systemDb.merchant.findUniqueOrThrow({
    where: { id: opts.merchantId },
    select: { name: true, country: true, currency: true, settings: { select: { shipsToCountries: true } } },
  });
  // A buyer in a country the store does not deliver to: say so (Shopify would only drop the items as "sold out").
  // shipsToCountries is read from Shopify by the AI visibility checks; empty = not read yet, Shopify decides.
  const buyerCountry = opts.countryCode?.toUpperCase() ?? null;
  const shipsTo = merchant.settings?.shipsToCountries ?? [];
  if (buyerCountry && shipsTo.length && !shipsTo.includes(buyerCountry)) {
    throw new CommerceError(
      "INVALID",
      `${merchant.name} does not deliver to ${buyerCountry}.`,
      `it delivers to: ${shipsTo.slice(0, 30).join(", ")}${shipsTo.length > 30 ? ", …" : ""}; ask for a delivery country this store serves, or search other stores`,
      { reason: "country", delivers_to: shipsTo },
    );
  }
  const cartId = randomId("cart");
  const db = forMerchant(opts.merchantId);
  await db.cart.create({
    data: {
      id: cartId,
      merchantId: opts.merchantId,
      commerceSessionId: opts.commerceSessionId ?? null,
      customerId: opts.customerId ?? null,
      currency: merchant.currency ?? "USD",
      platformKey: opts.platformKey ?? null,
      buyerCountry: opts.countryCode ?? null,
      expiresAt: new Date(Date.now() + CART_TTL_MS),
    },
  });

  const sf = opts.storefront ?? (await storefrontFor(opts.merchantId));
  const country = (opts.countryCode ?? merchant.country ?? "").toUpperCase();
  const data = await sf.query<{ cartCreate: MutationPayload }>(CART_CREATE, {
    input: {
      lines: lines.map((l) => ({ merchandiseId: toGid("ProductVariant", live.get(l.variantId)!.shopifyVariantId), quantity: l.quantity })),
      attributes: [{ key: CART_ATTRIBUTE, value: cartId }],
      ...(opts.discountCodes?.length ? { discountCodes: opts.discountCodes.slice(0, 5) } : {}),
      ...(/^[A-Z]{2}$/.test(country) ? { buyerIdentity: { countryCode: country } } : {}),
    },
  });
  let result;
  try {
    result = unwrap("cartCreate", data.cartCreate);
  } catch (err) {
    await db.cart.update({ where: { id: cartId }, data: { status: "ABANDONED" } });
    throw err;
  }
  const saved = await saveFromShopify(opts.merchantId, cartId, result.cart);
  const view = await cartView(saved, [...warnings, ...result.warnings]);
  // Shopify keeps lines it cannot sell (sold out, or not sold in the buyer's country) with quantity 0.
  if (view.item_count === 0) {
    await db.cart.update({ where: { id: cartId }, data: { status: "ABANDONED" } });
    throw new CommerceError(
      "OUT_OF_STOCK",
      `None of these items can be bought${buyerCountry ? ` for delivery to ${buyerCountry}` : ""} right now.`,
      "they are sold out, or not sold in that country; suggest other items or ask for another delivery country",
      { warnings: view.warnings },
    );
  }
  return view;
}

export async function loadCart(cartId: string, merchantId?: string) {
  const cart = await systemDb.cart.findUnique({ where: { id: cartId }, include: { items: true } });
  if (!cart || (merchantId && cart.merchantId !== merchantId)) {
    throw new CommerceError("NOT_FOUND", "That cart was not found.", "use a cart_id returned by create_cart in this conversation");
  }
  if (cart.expiresAt < new Date() || cart.status === "EXPIRED" || cart.status === "ABANDONED") {
    throw new CommerceError("EXPIRED", "That cart has expired. Please start a new one.", "call create_cart again");
  }
  if (!cart.shopifyCartId) throw new CommerceError("UNAVAILABLE", "That cart is not ready.");
  return cart;
}

function assertEditable(cart: Cart) {
  if (cart.status === "CONVERTED") throw new CommerceError("INVALID", "This cart was already ordered. Start a new cart for more items.", "call create_cart for new items");
}

export async function getCart(cartId: string, merchantId?: string) {
  const cart = await loadCart(cartId, merchantId);
  const sf = await storefrontFor(cart.merchantId);
  const data = await sf.query<{ cart: SfCart | null }>(CART_QUERY, { id: cart.shopifyCartId });
  if (!data.cart) {
    await forMerchant(cart.merchantId).cart.update({ where: { id: cart.id }, data: { status: "EXPIRED" } });
    throw new CommerceError("EXPIRED", "That cart has expired. Please start a new one.", "call create_cart again");
  }
  const saved = await saveFromShopify(cart.merchantId, cart.id, data.cart);
  return { view: await cartView(saved, []), cart: saved, shopifyCart: data.cart };
}

/**
 * Sets quantities: lines not in the cart are added, quantity 0 removes a line.
 * Variants are live-checked before they are added or increased.
 */
export async function updateCart(cartId: string, set: LineInput[], merchantId?: string) {
  const cart = await loadCart(cartId, merchantId);
  assertEditable(cart);
  const wanted = mergeLines(set);
  const current = new Map(cart.items.filter((i) => i.variantId).map((i) => [i.variantId!, i]));

  const toCheck = wanted.filter((w) => w.quantity > (current.get(w.variantId)?.quantity ?? 0)).map((w) => w.variantId);
  const live: Map<string, LiveVariant> = toCheck.length ? await checkAddable(cart.merchantId, toCheck) : new Map();

  const add: { merchandiseId: string; quantity: number }[] = [];
  const update: { id: string; quantity: number }[] = [];
  const remove: string[] = [];
  for (const w of wanted) {
    const line = current.get(w.variantId);
    if (!line) {
      if (w.quantity > 0) {
        const v = live.get(w.variantId);
        if (!v) throw new CommerceError("NOT_FOUND", "That item is not sold by this store.");
        add.push({ merchandiseId: toGid("ProductVariant", v.shopifyVariantId), quantity: w.quantity });
      }
    } else if (w.quantity === 0) {
      if (line.shopifyLineId) remove.push(line.shopifyLineId);
    } else if (w.quantity !== line.quantity && line.shopifyLineId) {
      update.push({ id: line.shopifyLineId, quantity: w.quantity });
    }
  }
  if (cart.items.length + add.length > MAX_LINES) throw new CommerceError("LIMIT", `A cart can hold up to ${MAX_LINES} different items.`);

  const sf = await storefrontFor(cart.merchantId);
  let latest: SfCart | null = null;
  const warnings: string[] = [];
  if (remove.length) {
    const r = unwrap("cartLinesRemove", (await sf.query<any>(CART_LINES_REMOVE, { cartId: cart.shopifyCartId, lineIds: remove })).cartLinesRemove);
    latest = r.cart;
    warnings.push(...r.warnings);
  }
  if (update.length) {
    const r = unwrap("cartLinesUpdate", (await sf.query<any>(CART_LINES_UPDATE, { cartId: cart.shopifyCartId, lines: update })).cartLinesUpdate);
    latest = r.cart;
    warnings.push(...r.warnings);
  }
  if (add.length) {
    const r = unwrap("cartLinesAdd", (await sf.query<any>(CART_LINES_ADD, { cartId: cart.shopifyCartId, lines: add })).cartLinesAdd);
    latest = r.cart;
    warnings.push(...r.warnings);
  }
  if (!latest) return getCart(cart.id).then((r) => r.view);
  const saved = await saveFromShopify(cart.merchantId, cart.id, latest);
  if (cart.status === "CHECKOUT_CREATED") {
    await forMerchant(cart.merchantId).cart.update({ where: { id: cart.id }, data: { status: "OPEN" } });
    saved.status = "OPEN";
  }
  return cartView(saved, warnings);
}

export async function applyDiscount(cartId: string, code: string, merchantId?: string) {
  const cart = await loadCart(cartId, merchantId);
  assertEditable(cart);
  const clean = code.trim().slice(0, 60);
  if (!/^[\p{L}\p{N}_-]+$/u.test(clean)) throw new CommerceError("INVALID", "That discount code does not look right.");
  const codes = [...new Set([...cart.discountCodes, clean])].slice(0, 5);
  const sf = await storefrontFor(cart.merchantId);
  const r = unwrap("cartDiscountCodesUpdate", (await sf.query<any>(CART_DISCOUNTS, { cartId: cart.shopifyCartId, codes })).cartDiscountCodesUpdate);
  const saved = await saveFromShopify(cart.merchantId, cart.id, r.cart);
  const applied = r.cart.discountCodes.find((d) => d.code.toLowerCase() === clean.toLowerCase());
  const view = await cartView(saved, r.warnings);
  view.discount_codes = r.cart.discountCodes;
  return { view, applicable: Boolean(applied?.applicable) };
}

/**
 * Logs the buyer in at the store's checkout: their Customer Account API token on the cart (shopify.dev, "checkout
 * authentication"). Best effort: when the store refuses it, checkout still works and the buyer logs in there.
 */
export async function setCartBuyer(cart: Cart, customerAccessToken: string): Promise<boolean> {
  try {
    const sf = await storefrontFor(cart.merchantId);
    const data = await sf.query<any>(CART_BUYER, {
      cartId: cart.shopifyCartId,
      buyerIdentity: { customerAccessToken, ...(cart.buyerCountry ? { countryCode: cart.buyerCountry } : {}) },
    });
    unwrap("cartBuyerIdentityUpdate", data.cartBuyerIdentityUpdate);
    return true;
  } catch (err) {
    log.warn("cart buyer identity not set", { cart: cart.id, error: String(err).slice(0, 300) });
    return false;
  }
}

/** Adds checkout attribution to the Shopify cart (shown to nobody; copied to the order as a note attribute). */
export async function tagCartForCheckout(cart: Cart, checkoutId: string) {
  const sf = await storefrontFor(cart.merchantId);
  const r = unwrap(
    "cartAttributesUpdate",
    (
      await sf.query<any>(CART_ATTRIBUTES, {
        cartId: cart.shopifyCartId,
        attributes: [
          { key: CART_ATTRIBUTE, value: cart.id },
          { key: "_miracle_checkout", value: checkoutId },
        ],
      })
    ).cartAttributesUpdate,
  );
  return r.cart;
}

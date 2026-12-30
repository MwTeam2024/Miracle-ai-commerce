import { createHash } from "node:crypto";
import type { Channel, Checkout } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { appUrl, env } from "../../env.server";
import { liveCheckVariants } from "../catalog/live.server";
import { formatMoney, sameMoney, toAmount } from "../catalog/money";
import { adminFor, loadMerchant } from "../merchants/access.server";
import { log } from "../observability/log.server";
import { calculateDraft, completeDraft, createDraft, deleteDraft, draftBasics, draftStatus, type DraftLine } from "../payments/draft-orders.server";
import { codAvailableFor, codeHash, codeMatches, codOtpPrompt, deliverCode, newCode, OTP_MAX_ATTEMPTS, OTP_MAX_SENDS, OTP_TTL_MS, SmsNotConfigured } from "../payments/otp.server";
import { decrypt, encrypt, hashIdentifier } from "../security/crypto.server";
import { randomId } from "../security/identity";
import { toGid } from "../shopify/gid";
import { buyerShopifyToken } from "../customers/customer-login.server";
import { getCart, loadCart, setCartBuyer, tagCartForCheckout } from "./cart.server";
import { CommerceError } from "./errors";
import { checkIndianAddress, type CodDetailsInput, type IndianAddress } from "./india";
import { recordOrderFromCheckout } from "./orders.server";
import { codConfirmPrompt, codConfirmUrl, tapToken, tapTokenMatches, UNCONFIRMED_TAG } from "./cod-confirm";

// Checkouts (spec section 9). Every mode needs an explicit buyer confirmation:
//   online        Shopify checkout: the buyer pays on the store's own checkout page (checkoutUrl of the cart).
//   payment_link  Draft order invoice: for surfaces without a browser cart; the order exists once the buyer pays.
//   cod           Cash on Delivery: exact total from Shopify → one-time code to the buyer's phone →
//                 the code is the purchase authorisation → draft order with "Due on fulfillment" terms → order.
// The same idempotency key never creates a second checkout or order.

const COD_TTL_MS = 30 * 60 * 1000;
const LINK_TTL_MS = 7 * 24 * 3600 * 1000;
const ONLINE_TTL_MS = 24 * 3600 * 1000;
const PHONE_WINDOW_MS = 15 * 60 * 1000;
/** Encryption context of a development store's test code (see otpTestCodeEnc and testCodesFor). */
export const testCodeAad = (checkoutId: string) => `${checkoutId}:test-otp`;

const PHONE_MAX = 5; // COD checkouts per phone per 15 minutes
const STORE_WINDOW_MS = 60 * 60 * 1000;
const STORE_MAX = 60; // COD checkouts per store per hour

export type CheckoutMethod = "online" | "payment_link" | "cod";
export type CheckoutContext = { platformKey: string; channel: Channel; merchantId?: string };

export type CheckoutView = {
  checkout_id: string;
  store: { id: string; name: string };
  method: CheckoutMethod;
  status: string;
  total: string | null;
  total_text: string;
  breakdown?: { subtotal_text: string; shipping_text: string; tax_text: string | null; taxes_included: boolean };
  checkout_url?: string | null;
  payment_url?: string | null;
  /** Cash on Delivery from an outside AI app: our page where the buyer types the code (never in the chat). */
  confirm_url?: string;
  otp?: { required: boolean; sent_to: string | null; expires_in_minutes: number }; // never the code itself
  order?: { name: string; financial_status: string | null } | null;
  next_step: string;
};

const METHOD_OF: Record<Checkout["mode"], CheckoutMethod> = {
  SHOPIFY_CHECKOUT: "online",
  PAYMENT_LINK: "payment_link",
  COD_DRAFT_ORDER: "cod",
  PROTOCOL_CHECKOUT: "online",
};

async function storeOf(merchantId: string) {
  const m = await systemDb.merchant.findUniqueOrThrow({ where: { id: merchantId }, select: { id: true, name: true, shopDomain: true, isDevStore: true } });
  return { id: m.id, name: m.name, shopDomain: m.shopDomain, isDevStore: m.isDevStore };
}

async function viewOf(c: Checkout, extra: Partial<CheckoutView> = {}): Promise<CheckoutView> {
  const method = METHOD_OF[c.mode];
  const { shopDomain, isDevStore, ...store } = await storeOf(c.merchantId);
  const order = c.status === "COMPLETED" ? await systemDb.order.findFirst({ where: { checkoutId: c.id }, select: { name: true, financialStatus: true } }) : null;
  const next: Record<string, string> = {
    online: "Give the buyer checkout_url. They enter their address and pay on the store's checkout page.",
    payment_link: "Give the buyer payment_url. The order is placed when they pay.",
    cod:
      c.status === "AWAITING_CONFIRMATION"
        ? "Ask the buyer for the 6-digit code we sent them, then call confirm_checkout with it."
        : "Tell the buyer their order number. They pay in cash on delivery.",
  };
  return {
    checkout_id: c.id,
    store,
    method,
    status: c.status,
    total: c.total != null ? String(c.total) : null,
    total_text: formatMoney(c.total, c.currency),
    ...(c.subtotal != null
      ? {
          breakdown: {
            subtotal_text: formatMoney(c.subtotal, c.currency),
            // Online: the buyer picks shipping on Shopify's checkout page, so no amount is known here yet.
            shipping_text:
              c.shippingTotal != null && toAmount(c.shippingTotal)! > 0
                ? formatMoney(c.shippingTotal, c.currency)
                : c.mode === "SHOPIFY_CHECKOUT"
                  ? SHIPPING_AT_CHECKOUT
                  : "Free",
            tax_text: c.taxTotal != null && toAmount(c.taxTotal)! > 0 ? formatMoney(c.taxTotal, c.currency) : null,
            taxes_included: true,
          },
        }
      : {}),
    checkout_url: c.mode === "SHOPIFY_CHECKOUT" ? c.checkoutUrl : undefined,
    payment_url: c.mode === "PAYMENT_LINK" ? c.invoiceUrl : undefined,
    order: order ? { name: order.name, financial_status: order.financialStatus } : null,
    next_step: c.status === "COMPLETED" && method !== "cod" ? "The order is placed." : next[method],
    ...extra,
    // Outside AI apps: the buyer types the code on our page, so it never passes through the chat.
    ...(c.channel === "MCP" && c.mode === "COD_DRAFT_ORDER" && c.status === "AWAITING_CONFIRMATION"
      ? codConfirmPrompt(codConfirmUrl(appUrl(), shopDomain, c.id), isDevStore)
      : {}),
  };
}

export const SHIPPING_AT_CHECKOUT = "Calculated at checkout";

function idempotencyKey(merchantId: string, given: string | undefined, parts: unknown[]): string {
  const base = given?.trim()
    ? `given:${given.trim().slice(0, 100)}`
    : `auto:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
  return `${merchantId}:${base}`;
}

function confirmationMethod(ctx: CheckoutContext): Checkout["confirmationMethod"] {
  return ctx.channel === "WIDGET" ? "BUTTON" : "PLATFORM";
}

// ---------------------------------------------------------------- create

export type CreateCheckoutInput = {
  ctx: CheckoutContext;
  cartId: string;
  method: CheckoutMethod;
  buyerConfirmed: boolean;
  idempotencyKey?: string;
  cod?: CodDetailsInput;
  commerceSessionId?: string | null;
  /** Logged-in buyer (MCP token or our store page): the checkout is theirs, and Shopify's checkout logs them in. */
  customer?: { customerId: string; sessionId: string } | null;
};

export async function createCheckout(input: CreateCheckoutInput): Promise<CheckoutView> {
  const cart = await loadCart(input.cartId, input.ctx.merchantId);
  if (cart.status === "CONVERTED") throw new CommerceError("INVALID", "This cart was already ordered.", "call create_cart for a new order");
  if (!cart.items.some((i) => i.quantity > 0)) throw new CommerceError("INVALID", "The cart is empty.", "add items with create_cart or update_cart first");
  const merchant = await loadMerchant(cart.merchantId);
  const settings = merchant?.settings;
  if (!merchant || !settings) throw new CommerceError("UNAVAILABLE", "This store is not available.");

  let key = idempotencyKey(cart.merchantId, input.idempotencyKey, [
    cart.id,
    input.method,
    cart.items.map((i) => [i.shopifyVariantId.toString(), i.quantity]),
    cart.discountCodes,
    input.cod?.phone ? String(input.cod.phone).replace(/\D/g, "") : null,
  ]);
  const existing = await systemDb.checkout.findUnique({ where: { idempotencyKey: key } });
  if (existing && existing.merchantId === cart.merchantId && !["CANCELLED", "EXPIRED", "FAILED"].includes(existing.status)) {
    return viewOf(existing, existing.mode === "COD_DRAFT_ORDER" && existing.status === "AWAITING_CONFIRMATION"
      ? { otp: { required: true, sent_to: null, expires_in_minutes: Math.max(0, Math.round(((existing.otpExpiresAt?.getTime() ?? 0) - Date.now()) / 60000)) } }
      : {});
  }
  // A cancelled or expired attempt with the same key: this is a new attempt.
  if (existing) key = `${key}:${Date.now()}`;

  // Live stock and price before anything is created.
  const live = await liveCheckVariants(cart.merchantId, cart.items.map((i) => i.variantId).filter((id): id is string => Boolean(id)));
  const gone = cart.items.filter((i) => !i.variantId || !live.get(i.variantId)?.available);
  if (gone.length) {
    throw new CommerceError("OUT_OF_STOCK", `Out of stock now: ${gone.map((g) => g.titleSnapshot).join(", ")}.`, "call update_cart with quantity 0 for these items, then try again");
  }
  const changed = cart.items.filter((i) => i.variantId && !sameMoney(live.get(i.variantId)!.price, i.unitPrice));
  if (changed.length) {
    const fresh = await getCart(cart.id);
    throw new CommerceError(
      "PRICE_CHANGED",
      `The price changed for: ${changed.map((c) => c.titleSnapshot).join(", ")}. The new total is ${fresh.view.total_text}.`,
      "show the buyer the new cart total and ask them to confirm again",
      { cart: fresh.view },
    );
  }

  if (input.buyerConfirmed !== true) {
    throw new CommerceError(
      "NEEDS_CONFIRMATION",
      "Please confirm the order first.",
      "show the buyer the cart (items, total) and the payment method, and call create_checkout with buyer_confirmed=true only after they say yes",
    );
  }

  if (input.method === "online") return createOnline(input, cart, key);
  if (input.method === "payment_link") {
    if (!settings.onlinePaymentEnabled) throw new CommerceError("PAYMENT_OFF", "This store does not take online payments through the assistant.");
    return createPaymentLink(input, cart, key);
  }
  if (input.method === "cod") {
    if (!settings.codEnabled) throw new CommerceError("PAYMENT_OFF", "This store does not offer Cash on Delivery.");
    if (merchant.country && merchant.country !== "IN") throw new CommerceError("PAYMENT_OFF", "Cash on Delivery is available for Indian stores only.");
    if (!codAvailableFor(settings.codOtpMode, merchant.isDevStore)) {
      throw new CommerceError("PAYMENT_OFF", "Cash on Delivery is not available right now. Please pay online.", "offer method online instead");
    }
    return createCod(input, cart, key, merchant.name, merchant.isDevStore, settings);
  }
  throw new CommerceError("INVALID", "Unknown payment method.", 'method must be "online", "payment_link" or "cod"');
}

type LoadedCart = Awaited<ReturnType<typeof loadCart>>;

async function createOnline(input: CreateCheckoutInput, cart: LoadedCart, key: string): Promise<CheckoutView> {
  const db = forMerchant(cart.merchantId);
  const id = randomId("chk");
  // Logged-in buyer: Shopify's checkout opens logged in to their account at the store (saved addresses).
  if (input.customer) {
    const token = await buyerShopifyToken(input.customer.sessionId);
    if (token) await setCartBuyer(cart, token);
  }
  const sfCart = await tagCartForCheckout(cart, id);
  const total = sfCart.cost.totalAmount.amount;
  const checkout = await db.checkout.create({
    data: {
      id,
      merchantId: cart.merchantId,
      cartId: cart.id,
      customerId: input.customer?.customerId ?? null,
      commerceSessionId: input.commerceSessionId ?? cart.commerceSessionId,
      mode: "SHOPIFY_CHECKOUT",
      status: "HANDED_OFF",
      platformKey: input.ctx.platformKey,
      channel: input.ctx.channel,
      idempotencyKey: key,
      checkoutUrl: sfCart.checkoutUrl,
      currency: sfCart.cost.totalAmount.currencyCode,
      subtotal: sfCart.cost.subtotalAmount.amount,
      total,
      buyerConfirmedAt: new Date(),
      confirmationMethod: confirmationMethod(input.ctx),
      expiresAt: new Date(Date.now() + ONLINE_TTL_MS),
    },
  });
  await db.paymentTransaction.create({
    data: { merchantId: cart.merchantId, checkoutId: id, kind: "SHOPIFY_CHECKOUT", status: "PENDING", amount: total, currency: checkout.currency, idempotencyKey: `chk:${id}` },
  });
  await db.cart.update({ where: { id: cart.id }, data: { status: "CHECKOUT_CREATED", checkoutUrl: sfCart.checkoutUrl } });
  await audit(cart.merchantId, "checkout.create", id, { mode: "SHOPIFY_CHECKOUT", platform: input.ctx.platformKey });
  return viewOf(checkout);
}

const draftLines = (cart: LoadedCart): DraftLine[] =>
  cart.items.map((i) => ({ variantGid: toGid("ProductVariant", i.shopifyVariantId), quantity: i.quantity }));

const tagsFor = (ctx: CheckoutContext, mode: "COD" | "Online") => ["miracle-ai", mode, `via-${ctx.platformKey.replace(/_/g, "-")}`];

async function createPaymentLink(input: CreateCheckoutInput, cart: LoadedCart, key: string): Promise<CheckoutView> {
  const db = forMerchant(cart.merchantId);
  const id = randomId("chk");
  const admin = await adminFor(cart.merchantId);
  const draft = await createDraft(admin, {
    lines: draftLines(cart),
    discountCodes: cart.discountCodes,
    tags: tagsFor(input.ctx, "Online"),
    note: "Payment link created by the Miracle AI shopping assistant. Becomes an order when the buyer pays.",
    attributes: [{ key: "_miracle_checkout", value: id }],
  });
  if (!draft.invoiceUrl) {
    await deleteDraft(admin, draft.id).catch(() => undefined);
    throw new CommerceError("UNAVAILABLE", "The store could not create a payment link.");
  }
  const t = draft.totals;
  const checkout = await db.checkout.create({
    data: {
      id,
      merchantId: cart.merchantId,
      cartId: cart.id,
      customerId: input.customer?.customerId ?? null,
      commerceSessionId: input.commerceSessionId ?? cart.commerceSessionId,
      mode: "PAYMENT_LINK",
      status: "HANDED_OFF",
      platformKey: input.ctx.platformKey,
      channel: input.ctx.channel,
      idempotencyKey: key,
      shopifyDraftOrderId: BigInt(draft.id.split("/").pop()!),
      invoiceUrl: draft.invoiceUrl,
      currency: t.currency,
      subtotal: t.subtotal,
      shippingTotal: t.shipping,
      taxTotal: t.tax,
      total: t.total,
      buyerConfirmedAt: new Date(),
      confirmationMethod: confirmationMethod(input.ctx),
      expiresAt: new Date(Date.now() + LINK_TTL_MS),
    },
  });
  await db.paymentTransaction.create({
    data: { merchantId: cart.merchantId, checkoutId: id, kind: "PAYMENT_LINK", status: "PENDING", amount: t.total, currency: t.currency, idempotencyKey: `chk:${id}` },
  });
  await db.cart.update({ where: { id: cart.id }, data: { status: "CHECKOUT_CREATED" } });
  await audit(cart.merchantId, "checkout.create", id, { mode: "PAYMENT_LINK", platform: input.ctx.platformKey });
  return viewOf(checkout);
}

type Settings = NonNullable<NonNullable<Awaited<ReturnType<typeof loadMerchant>>>["settings"]>;

async function createCod(
  input: CreateCheckoutInput,
  cart: LoadedCart,
  key: string,
  storeName: string,
  isDevStore: boolean,
  settings: Settings,
): Promise<CheckoutView> {
  const address = checkIndianAddress(input.cod);
  const db = forMerchant(cart.merchantId);
  const phoneHash = await hashIdentifier(address.phoneDigits);

  const [byPhone, byStore] = await Promise.all([
    db.checkout.count({ where: { buyerPhoneHash: phoneHash, mode: "COD_DRAFT_ORDER", createdAt: { gt: new Date(Date.now() - PHONE_WINDOW_MS) } } }),
    db.checkout.count({ where: { mode: "COD_DRAFT_ORDER", createdAt: { gt: new Date(Date.now() - STORE_WINDOW_MS) } } }),
  ]);
  if (byPhone >= PHONE_MAX || byStore >= STORE_MAX) throw new CommerceError("LIMIT", "Too many order attempts. Please try again in a few minutes.");

  const admin = await adminFor(cart.merchantId);
  const basics = await draftBasics(admin, cart.merchantId);
  const shippingCharge =
    settings.codDeliveryCharge != null && toAmount(settings.codDeliveryCharge)! > 0
      ? { amount: String(settings.codDeliveryCharge), currencyCode: basics.currency, title: "Delivery" }
      : null;
  const totals = await calculateDraft(admin, {
    lines: draftLines(cart),
    address: draftAddress(address),
    shippingCharge,
    discountCodes: cart.discountCodes,
  });
  if (settings.codMaxAmount != null && Number(totals.total) > Number(settings.codMaxAmount)) {
    throw new CommerceError(
      "PAYMENT_OFF",
      `Cash on Delivery is available for orders up to ${formatMoney(settings.codMaxAmount, totals.currency)}. Please pay online.`,
      "offer method online instead",
    );
  }

  const id = randomId("chk");
  const code = newCode();
  const totalText = formatMoney(totals.total, totals.currency);
  let delivery;
  try {
    delivery = await deliverCode({ merchantOtpMode: settings.codOtpMode, isDevStore, phoneDigits: address.phoneDigits, code, storeName, totalText });
  } catch (err) {
    if (err instanceof SmsNotConfigured) throw new CommerceError("PAYMENT_OFF", "Cash on Delivery is not available right now. Please pay online.");
    throw new CommerceError("UNAVAILABLE", "We could not send the confirmation code. Please try again.");
  }

  const checkout = await db.checkout.create({
    data: {
      id,
      merchantId: cart.merchantId,
      cartId: cart.id,
      customerId: input.customer?.customerId ?? null,
      commerceSessionId: input.commerceSessionId ?? cart.commerceSessionId,
      mode: "COD_DRAFT_ORDER",
      status: "AWAITING_CONFIRMATION",
      platformKey: input.ctx.platformKey,
      channel: input.ctx.channel,
      idempotencyKey: key,
      currency: totals.currency,
      subtotal: totals.subtotal,
      shippingTotal: totals.shipping,
      taxTotal: totals.tax,
      total: totals.total,
      confirmationMethod: "OTP",
      buyerDataEnc: await encrypt(JSON.stringify(address), id),
      buyerPhoneHash: phoneHash,
      otpHash: codeHash(id, code),
      otpTestCodeEnc: delivery.mode === "test" ? await encrypt(code, testCodeAad(id)) : null,
      otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
      otpSends: 1,
      expiresAt: new Date(Date.now() + COD_TTL_MS),
    },
  });
  await audit(cart.merchantId, "checkout.create", id, { mode: "COD_DRAFT_ORDER", platform: input.ctx.platformKey, otp: delivery.mode });
  return viewOf(checkout, codOtpPrompt(delivery, address.phoneMasked));
}

function draftAddress(a: IndianAddress) {
  return {
    firstName: a.firstName,
    lastName: a.lastName,
    address1: a.address1,
    city: a.city,
    provinceCode: a.stateCode,
    provinceName: a.stateName,
    zip: a.zip,
    countryCode: "IN",
    phone: a.phone,
  };
}

// ---------------------------------------------------------------- confirm (COD code) / resend

async function loadCheckout(checkoutId: string, merchantId?: string) {
  const c = await systemDb.checkout.findUnique({ where: { id: checkoutId } });
  if (!c || (merchantId && c.merchantId !== merchantId)) {
    throw new CommerceError("NOT_FOUND", "That checkout was not found.", "use a checkout_id returned by create_checkout");
  }
  return c;
}

export async function confirmCheckout(opts: { checkoutId: string; otp?: string; resend?: boolean; merchantId?: string }): Promise<CheckoutView> {
  const c = await loadCheckout(opts.checkoutId, opts.merchantId);
  if (c.status === "COMPLETED") return viewOf(c);
  if (c.mode !== "COD_DRAFT_ORDER") return refreshCheckout(c);
  if (c.status !== "AWAITING_CONFIRMATION" || c.expiresAt < new Date()) {
    throw new CommerceError("EXPIRED", "This order request has expired. Please start the checkout again.", "call create_checkout again");
  }
  const db = forMerchant(c.merchantId);

  if (opts.resend) {
    if (!c.otpHash) throw new CommerceError("EXPIRED", "This order is already being placed. Please wait a moment.");
    if (c.otpSends >= OTP_MAX_SENDS) throw new CommerceError("OTP_LIMIT", "Too many codes were sent. Please start again later.");
    const merchant = await loadMerchant(c.merchantId);
    const address: IndianAddress = JSON.parse(await decrypt(c.buyerDataEnc!, c.id));
    const code = newCode();
    const lock = await db.checkout.updateMany({
      where: { id: c.id, status: "AWAITING_CONFIRMATION", otpSends: c.otpSends },
      data: { otpSends: { increment: 1 } }, // the old code stays valid until the new one is on its way
    });
    if (!lock.count) throw new CommerceError("EXPIRED", "Please try again.");
    const delivery = await deliverCode({
      merchantOtpMode: merchant?.settings?.codOtpMode ?? "sms",
      isDevStore: Boolean(merchant?.isDevStore),
      phoneDigits: address.phoneDigits,
      code,
      storeName: merchant?.name ?? "",
      totalText: formatMoney(c.total, c.currency),
    }).catch(() => {
      throw new CommerceError("UNAVAILABLE", "We could not send the code. Please try again.");
    });
    await db.checkout.updateMany({
      where: { id: c.id, status: "AWAITING_CONFIRMATION", otpHash: c.otpHash },
      data: {
        otpHash: codeHash(c.id, code),
        otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
        otpAttempts: 0,
        otpTestCodeEnc: delivery.mode === "test" ? await encrypt(code, testCodeAad(c.id)) : null,
      },
    });
    return viewOf(c, codOtpPrompt(delivery, address.phoneMasked));
  }

  const code = String(opts.otp ?? "").replace(/\D/g, "");
  if (!c.otpHash) throw new CommerceError("EXPIRED", "This order is already being placed. Please wait a moment.");
  if (!c.otpExpiresAt || c.otpExpiresAt < new Date()) throw new CommerceError("OTP_EXPIRED", "The code has expired.", "call confirm_checkout with resend=true to send a new code");
  if (c.otpAttempts >= OTP_MAX_ATTEMPTS) throw new CommerceError("OTP_LIMIT", "Too many wrong codes.");
  if (!codeMatches(c.id, code, c.otpHash)) {
    const after = await db.checkout.update({ where: { id: c.id }, data: { otpAttempts: { increment: 1 } } });
    if (after.otpAttempts >= OTP_MAX_ATTEMPTS) {
      await db.checkout.updateMany({ where: { id: c.id, status: "AWAITING_CONFIRMATION" }, data: { status: "CANCELLED", otpHash: null, otpTestCodeEnc: null, buyerDataEnc: null } });
      throw new CommerceError("OTP_LIMIT", "Too many wrong codes. The order request was cancelled.");
    }
    throw new CommerceError("OTP_WRONG", "That code is not right. Please check the message we sent and try again.");
  }

  // Only one request may place the order: the one that clears the code hash.
  const lock = await db.checkout.updateMany({
    where: { id: c.id, status: "AWAITING_CONFIRMATION", otpHash: c.otpHash },
    data: { otpHash: null, otpTestCodeEnc: null, buyerConfirmedAt: new Date() },
  });
  if (!lock.count) throw new CommerceError("EXPIRED", "This order is already being placed. Please wait a moment.");
  return placeCod(c);
}

/**
 * What the chat card needs for its "Place order" button (cod-confirm.ts), or null when the button is not offered.
 * Goes into _meta only: never into what the model reads.
 */
export async function codTapFor(checkoutId: string): Promise<{ checkout_id: string; tap_token: string; deliver_to: string } | null> {
  const c = await systemDb.checkout.findUnique({ where: { id: checkoutId }, include: { merchant: { select: { isDevStore: true } } } });
  if (!c?.merchant.isDevStore || !canTap(c) || !c.otpHash || !c.buyerDataEnc) return null;
  const a: IndianAddress = JSON.parse(await decrypt(c.buyerDataEnc, c.id));
  return {
    checkout_id: c.id,
    tap_token: tapToken(env().APP_HASH_SECRET, c.id, c.otpHash),
    deliver_to: `${a.firstName} ${a.lastName}`.trim() + `, ${a.address1}, ${a.city}, ${a.stateName} ${a.zip} (${a.phoneMasked}, ${a.email})`,
  };
}

const canTap = (c: Checkout) =>
  c.channel === "MCP" && c.mode === "COD_DRAFT_ORDER" && c.status === "AWAITING_CONFIRMATION" &&
  c.expiresAt > new Date() && c.otpExpiresAt !== null && c.otpExpiresAt > new Date();

/** The buyer tapped "Place order" on the chat card. Development stores only. */
export async function placeCodByTap(opts: { checkoutId: string; token: string; merchantId: string }): Promise<CheckoutView> {
  const c = await loadCheckout(opts.checkoutId, opts.merchantId);
  if (c.status === "COMPLETED") return viewOf(c); // a second tap, or a retry after a lost answer
  const merchant = await loadMerchant(c.merchantId);
  if (!merchant?.isDevStore) throw new CommerceError("DENIED", "This store asks for a code to confirm the order.", "give the buyer confirm_url");
  if (!canTap(c)) throw new CommerceError("EXPIRED", "This order request has expired. Please start the checkout again.", "call create_checkout again");
  if (!tapTokenMatches(env().APP_HASH_SECRET, c.id, c.otpHash, opts.token)) {
    throw new CommerceError("DENIED", "Only the buyer can place this order, with the button on the card.", "ask the buyer to tap Place order, or give them confirm_url");
  }
  const lock = await forMerchant(c.merchantId).checkout.updateMany({
    where: { id: c.id, status: "AWAITING_CONFIRMATION", otpHash: c.otpHash },
    data: { otpHash: null, otpTestCodeEnc: null, buyerConfirmedAt: new Date(), confirmationMethod: "BUTTON" },
  });
  if (!lock.count) throw new CommerceError("EXPIRED", "This order is already being placed. Please wait a moment.");
  return placeCod(c, "tap");
}

async function placeCod(c: Checkout, how: "code" | "tap" = "code"): Promise<CheckoutView> {
  const db = forMerchant(c.merchantId);
  const cart = c.cartId ? await db.cart.findUnique({ where: { id: c.cartId }, include: { items: true } }) : null;
  if (!cart) throw new CommerceError("NOT_FOUND", "The cart for this order is gone.");
  const address: IndianAddress = JSON.parse(await decrypt(c.buyerDataEnc!, c.id));
  const merchant = await loadMerchant(c.merchantId);
  const admin = await adminFor(c.merchantId);
  const basics = await draftBasics(admin, c.merchantId);
  const charge = merchant?.settings?.codDeliveryCharge;

  let draftId: string | null = null;
  try {
    const draft = await createDraft(admin, {
      lines: cart.items.map((i) => ({ variantGid: toGid("ProductVariant", i.shopifyVariantId), quantity: i.quantity })),
      address: draftAddress(address),
      email: address.email,
      shippingCharge: charge != null && toAmount(charge)! > 0 ? { amount: String(charge), currencyCode: basics.currency, title: "Delivery" } : null,
      discountCodes: cart.discountCodes,
      paymentTermsTemplateId: basics.fulfillmentTermsId,
      tags: [...tagsFor({ platformKey: c.platformKey ?? "own_widget", channel: c.channel ?? "WIDGET" }, "COD"), ...(how === "tap" ? [UNCONFIRMED_TAG] : [])],
      note:
        "Cash on Delivery order placed through the Miracle AI shopping assistant. " +
        (how === "tap"
          ? "The buyer tapped Place order in the chat. The phone number is NOT verified: call the buyer before shipping."
          : "The buyer confirmed it with a one-time code."),
      attributes: [{ key: "_miracle_checkout", value: c.id }],
    });
    draftId = draft.id;
    if (!sameMoney(draft.totals.total, c.total)) {
      throw new CommerceError(
        "PRICE_CHANGED",
        `The total changed to ${formatMoney(draft.totals.total, draft.totals.currency)}. Please start the checkout again.`,
        "call create_checkout again so the buyer sees the new total",
      );
    }
    const order = await completeDraft(admin, draft.id);
    draftId = null; // completed drafts are kept by Shopify
    await recordOrderFromCheckout(c, {
      shopifyOrderGid: order.id,
      name: order.name,
      financialStatus: order.displayFinancialStatus,
      total: order.totalPriceSet.shopMoney.amount,
      currency: order.totalPriceSet.shopMoney.currencyCode,
      draftId: draft.id,
      phoneHash: c.buyerPhoneHash,
      emailHash: address.email ? await hashIdentifier(address.email) : null,
    });
    const done = await db.checkout.update({
      where: { id: c.id },
      data: { status: "COMPLETED", buyerDataEnc: null, otpTestCodeEnc: null, shopifyDraftOrderId: BigInt(draft.id.split("/").pop()!) },
    });
    await db.cart.update({ where: { id: cart.id }, data: { status: "CONVERTED" } });
    await audit(c.merchantId, "checkout.complete", c.id, { mode: "COD_DRAFT_ORDER", order: order.name });
    return viewOf(done);
  } catch (err) {
    if (draftId) await deleteDraft(admin, draftId).catch((e) => log.warn("COD draft cleanup failed", { error: String(e) }));
    await db.checkout.update({ where: { id: c.id }, data: { status: "FAILED", buyerDataEnc: null, otpTestCodeEnc: null } });
    throw err;
  }
}

// ---------------------------------------------------------------- status, cancel

/** Online checkouts and payment links: was the order placed? (orders/create webhook usually tells us first.) */
async function refreshCheckout(c: Checkout): Promise<CheckoutView> {
  if (c.mode === "PAYMENT_LINK" && c.status === "HANDED_OFF" && c.shopifyDraftOrderId) {
    const admin = await adminFor(c.merchantId);
    const d = await draftStatus(admin, toGid("DraftOrder", c.shopifyDraftOrderId));
    if (d?.order) {
      const updated = await forMerchant(c.merchantId).checkout.update({ where: { id: c.id }, data: { status: "COMPLETED" } });
      return viewOf(updated);
    }
    if (!d) {
      const updated = await forMerchant(c.merchantId).checkout.update({ where: { id: c.id }, data: { status: "CANCELLED" } });
      return viewOf(updated);
    }
  }
  return viewOf(c);
}

export async function getCheckout(checkoutId: string, merchantId?: string) {
  return refreshCheckout(await loadCheckout(checkoutId, merchantId));
}

export async function cancelCheckout(checkoutId: string, merchantId?: string): Promise<CheckoutView> {
  const c = await loadCheckout(checkoutId, merchantId);
  const db = forMerchant(c.merchantId);
  if (c.status === "COMPLETED") {
    throw new CommerceError("CANNOT_CANCEL", "This order is already placed. Please contact the store to cancel it.");
  }
  if (["CANCELLED", "EXPIRED", "FAILED"].includes(c.status)) return viewOf(c);
  if (c.mode === "PAYMENT_LINK" && c.shopifyDraftOrderId) {
    const admin = await adminFor(c.merchantId);
    const d = await draftStatus(admin, toGid("DraftOrder", c.shopifyDraftOrderId));
    if (d?.order) throw new CommerceError("CANNOT_CANCEL", "This order is already paid. Please contact the store to cancel it.");
    if (d) await deleteDraft(admin, toGid("DraftOrder", c.shopifyDraftOrderId)).catch(() => undefined);
  }
  const updated = await db.checkout.update({
    where: { id: c.id },
    data: { status: "CANCELLED", otpHash: null, otpTestCodeEnc: null, buyerDataEnc: null },
  });
  if (c.cartId) await db.cart.updateMany({ where: { id: c.cartId, status: "CHECKOUT_CREATED" }, data: { status: "OPEN" } });
  await audit(c.merchantId, "checkout.cancel", c.id, {});
  return viewOf(updated, {
    next_step:
      c.mode === "SHOPIFY_CHECKOUT"
        ? "Cancelled here. If the buyer still opens the old checkout link and pays, the store receives that order."
        : "Cancelled.",
  });
}

/**
 * Development store in "test" mode: the codes waiting for a buyer, for the app admin only (behind the Shopify admin
 * login). Never call this from an AI, store chat or API surface: the code is what proves the buyer agreed.
 */
export async function testCodesFor(merchantId: string) {
  const rows = await forMerchant(merchantId).checkout.findMany({
    where: { status: "AWAITING_CONFIRMATION", otpTestCodeEnc: { not: null }, otpExpiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, otpTestCodeEnc: true, buyerDataEnc: true, total: true, currency: true, platformKey: true, otpExpiresAt: true },
  });
  return Promise.all(
    rows.map(async (r) => {
      const buyer = r.buyerDataEnc ? (JSON.parse(await decrypt(r.buyerDataEnc, r.id)) as IndianAddress) : null;
      return {
        id: r.id,
        code: await decrypt(r.otpTestCodeEnc!, testCodeAad(r.id)),
        phone: buyer?.phoneMasked ?? "",
        total: r.total != null ? formatMoney(r.total, r.currency) : "-",
        platformKey: r.platformKey,
        expiresAt: r.otpExpiresAt!.toISOString(),
      };
    }),
  );
}

/** Maintenance job: close COD requests nobody confirmed and remove their buyer data. */
export async function expireCheckouts() {
  const now = new Date();
  const r = await systemDb.checkout.updateMany({
    where: { status: { in: ["AWAITING_CONFIRMATION", "CREATED"] }, expiresAt: { lt: now } },
    data: { status: "EXPIRED", otpHash: null, otpTestCodeEnc: null, buyerDataEnc: null },
  });
  const r2 = await systemDb.checkout.updateMany({
    where: { status: { in: ["CANCELLED", "EXPIRED", "FAILED", "COMPLETED"] }, OR: [{ buyerDataEnc: { not: null } }, { otpTestCodeEnc: { not: null } }] },
    data: { buyerDataEnc: null, otpHash: null, otpTestCodeEnc: null },
  });
  return { expired: r.count, scrubbed: r2.count };
}

async function audit(merchantId: string, action: string, checkoutId: string, metadata: Record<string, unknown>) {
  await forMerchant(merchantId).auditLog.create({
    data: { merchantId, actorType: "BUYER", action, targetType: "checkout", targetId: checkoutId, metadata: metadata as any },
  });
}

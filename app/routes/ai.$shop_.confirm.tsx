import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { forMerchant } from "../db.server";
import { confirmCheckout, getCheckout, type CheckoutView } from "../modules/commerce/checkout.server";
import { codConfirmUrl } from "../modules/commerce/cod-confirm";
import { isCommerceError } from "../modules/commerce/errors";
import { MerchantUnavailable, type MerchantWithSettings } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { htmlResponse, messagePageHtml } from "../modules/protocols/link/aipage";
import { aiPageMerchant, aiPageUrl, codTestMode, storeUrlOf } from "../modules/protocols/link/aipage.server";
import { isCheckoutId } from "../modules/protocols/link/cod-link.server";
import { codCodeHtml, codDoneHtml } from "../modules/protocols/link/cod-page";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// /ai/<shop>/confirm?checkout=<id>: where a buyer confirms a Cash on Delivery order started in an outside AI app
// (confirm_url of create_checkout, commerce/cod-confirm.ts). The code is typed here, never in the chat.
//   GET  shows the total and the code box. It never changes anything (AI apps open links to build previews).
//   POST step=confirm places the order with the right code; step=resend sends a new one. Tries and sends are limited
//        per checkout (confirmCheckout) and per address (here).
// The page shows no name, address or phone number: whoever has the link sees only the items and the total.

const MAX_BODY = 1024;
const RETRY = new Set(["OTP_WRONG", "OTP_EXPIRED", "OTP_LIMIT", "UNAVAILABLE"]);

const page = (title: string, message: string, status: number) => htmlResponse(messagePageHtml(title, message), { status });
const notFound = () => page("Order request not found", "This link is not valid. Please start again from the chat.", 404);
const slowDown = () => page("Please wait", "Too many tries. Please try again in a few minutes.", 429);

function failure(err: unknown, shop: string | undefined) {
  if (err instanceof MerchantUnavailable) return page("Store not available", err.message, err.code === "NOT_FOUND" ? 404 : 403);
  if (isCommerceError(err)) {
    return err.code === "NOT_FOUND" ? notFound() : page("Please start again", `${err.publicMessage} Go back to the chat to start a new order.`, 409);
  }
  log.error("cod confirm page failed", err, { shop });
  return page("Something went wrong", "Please try again in a minute.", 500);
}

async function render(m: MerchantWithSettings, view: CheckoutView, request: Request, extra: { error?: string; notice?: string } = {}) {
  if (view.method !== "cod") return notFound();
  if (view.status === "COMPLETED" && view.order) {
    return htmlResponse(codDoneHtml({ storeName: m.name, storeUrl: storeUrlOf(m), orderName: view.order.name, totalText: view.total_text }));
  }
  if (view.status !== "AWAITING_CONFIRMATION") {
    return page("This order request is closed", "It was cancelled or has expired. Go back to the chat to start a new order.", 409);
  }
  const row = await forMerchant(m.id).checkout.findFirst({
    where: { id: view.checkout_id },
    select: { expiresAt: true, cart: { select: { items: { select: { titleSnapshot: true, quantity: true } } } } },
  });
  if (!row || row.expiresAt < new Date()) {
    return page("This order request has expired", "Go back to the chat to start a new order.", 409);
  }
  const items = (row.cart?.items ?? []).filter((i) => i.quantity > 0);
  const origin = aiPageUrl(m, request).replace(/\/ai\/[^/]+$/, "");
  return htmlResponse(
    codCodeHtml({
      storeName: m.name,
      itemName: items.map((i) => (i.quantity > 1 ? `${i.titleSnapshot} × ${i.quantity}` : i.titleSnapshot)).join(", ") || "Your order",
      qty: 1, // quantities are in the item names
      totalText: view.total_text,
      breakdown: view.breakdown ?? null,
      sentTo: null,
      testMode: codTestMode(m),
      checkoutId: view.checkout_id,
      actionUrl: codConfirmUrl(origin, m.shopDomain, view.checkout_id),
      ...extra,
    }),
    { status: extra.error ? 400 : 200 },
  );
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `cod-confirm-page:${clientIp(request)}`, max: 60, windowSec: 60 });
  if (!limit.ok) return slowDown();
  try {
    const m = await aiPageMerchant(params.shop);
    const id = new URL(request.url).searchParams.get("checkout");
    if (!isCheckoutId(id)) return notFound();
    return await render(m, await getCheckout(id, m.id), request);
  } catch (err) {
    return failure(err, params.shop);
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("Request too large", { status: 413 });
  const limit = await hit({ key: `cod-confirm:${clientIp(request)}`, max: 20, windowSec: 600 });
  if (!limit.ok) return slowDown();
  try {
    const m = await aiPageMerchant(params.shop);
    const id = new URL(request.url).searchParams.get("checkout");
    if (!isCheckoutId(id)) return notFound();
    const current = await getCheckout(id, m.id);
    if (current.method !== "cod") return notFound();
    if (current.status !== "AWAITING_CONFIRMATION") return await render(m, current, request);

    const form = await request.formData();
    const step = form.get("step");
    const code = String(form.get("code") ?? "").replace(/\D/g, "");
    if (step !== "resend" && code.length !== 6) return await render(m, current, request, { error: "Please type the 6-digit code." });
    try {
      const view = await confirmCheckout({ checkoutId: id, merchantId: m.id, ...(step === "resend" ? { resend: true } : { otp: code }) });
      if (view.status === "COMPLETED") log.info("cod order confirmed on our page", { merchantId: m.id, checkout: id });
      return await render(m, view, request, step === "resend" ? { notice: "A new code was sent." } : {});
    } catch (err) {
      // A wrong or old code: show the box again, unless that closed the request.
      if (isCommerceError(err) && RETRY.has(err.code)) {
        const now = await getCheckout(id, m.id);
        if (now.status === "AWAITING_CONFIRMATION") return await render(m, now, request, { error: err.publicMessage });
      }
      throw err;
    }
  } catch (err) {
    return failure(err, params.shop);
  }
};

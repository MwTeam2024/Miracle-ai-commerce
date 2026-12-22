import { randomBytes } from "node:crypto";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { CheckoutView } from "../modules/commerce/checkout.server";
import { MerchantUnavailable, type MerchantWithSettings } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { htmlResponse, messagePageHtml, parseQty } from "../modules/protocols/link/aipage";
import { aiPageMerchant, aiPageUrl, buyCheck, codOffered, codTestMode, storePermalink, storeUrlOf } from "../modules/protocols/link/aipage.server";
import { checkoutConfig, forwardPageHtml, sourceOf } from "../modules/protocols/link/checkout-link";
import { codCheckoutStep, isCheckoutId, startCodOrder, type CodStep } from "../modules/protocols/link/cod-link.server";
import { codCodeHtml, codDoneHtml, codFormHtml, EMPTY_FIELDS, readCodFields } from "../modules/protocols/link/cod-page";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// /ai/<shop>/buy?v=<variant_id>&q=<qty>[&pay=online]#name=...&phone=...: the Buy link on the AI page.
//   Store with Cash on Delivery: our short page with the details filled in; "Send code" texts a 6-digit code to the
//     buyer's mobile and "Place order" with that code creates the order (cod-page.ts). No checkout page. It links to
//     pay=online for buyers who want to pay online. The Buy link opens this page even when the AI assistant ignored the
//     page's guide (assistants treat web pages as untrusted and do not always collect the details in the chat).
//   Otherwise, or with pay=online: a small page forwards the buyer at once to the store's own checkout with the
//     details from the chat filled in (checkout-link.ts).
// The details after "#" never reach this server: the page reads them in the browser. GET creates nothing, so AI
// assistants and crawlers may open the link safely; only the buyer's POST with the right code places an order.

const MAX_BODY = 4 * 1024;

function failure(err: unknown, shop: string | undefined) {
  if (err instanceof MerchantUnavailable) {
    return htmlResponse(messagePageHtml("Store not available", err.message), { status: err.code === "NOT_FOUND" ? 404 : 403 });
  }
  log.error("ai buy link failed", err, { shop });
  return htmlResponse(messagePageHtml("Something went wrong", "Please try again in a minute."), { status: 500 });
}

const nonce = () => randomBytes(16).toString("base64");

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `ai-page:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return htmlResponse(messagePageHtml("Please wait", "Too many requests. Try again in a minute."), { status: 429 });
  try {
    const m = await aiPageMerchant(params.shop);
    const url = new URL(request.url);
    const variantId = url.searchParams.get("v") ?? "";
    const qty = parseQty(url.searchParams.get("q")) ?? 1;
    const check = await buyCheck(m, variantId);
    if (!check.ok) return htmlResponse(messagePageHtml(check.title, check.message, aiPageUrl(m, request)), { status: check.status });
    const source = sourceOf(url.searchParams.get("utm_source"));

    if (url.searchParams.get("pay") !== "online" && codOffered(m)) {
      log.info("ai buy link opened", { merchantId: m.id, source, method: "cod" });
      const n = nonce();
      const html = codFormHtml({
        storeName: m.name,
        storeUrl: storeUrlOf(m),
        itemName: check.itemName,
        imageUrl: check.imageUrl,
        price: check.price,
        currency: check.currency,
        qty,
        values: EMPTY_FIELDS, // filled in the browser from the part after "#"
        actionUrl: codActionUrl(m, request, variantId, qty),
        onlineUrl: onlineUrl(m, request, variantId, qty, source),
        nonce: n,
      });
      return htmlResponse(html, { scriptNonce: n });
    }

    const store = await storePermalink(m);
    const cfg = checkoutConfig({
      permalink: store.permalink,
      ucpVersion: store.version,
      shopDomain: m.shopDomain,
      variantId: check.shopifyVariantId,
      qty,
      country: m.country,
      source,
    });
    log.info("ai buy link opened", { merchantId: m.id, source, method: "checkout", permalink: Boolean(store.permalink) });
    const n = nonce();
    return htmlResponse(forwardPageHtml({ storeName: m.name, itemName: check.itemName, cfg, nonce: n }), { scriptNonce: n });
  } catch (err) {
    return failure(err, params.shop);
  }
};

function codActionUrl(m: { shopDomain: string }, request: Request, variantId: string, qty: number) {
  return `${aiPageUrl(m, request)}/buy?v=${encodeURIComponent(variantId)}&q=${qty}&pay=cod`;
}

function onlineUrl(m: { shopDomain: string }, request: Request, variantId: string, qty: number, source: string) {
  return `${aiPageUrl(m, request)}/buy?v=${encodeURIComponent(variantId)}&q=${qty}&pay=online&utm_source=${encodeURIComponent(source)}`;
}

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("Request too large", { status: 413 });
  const ip = clientIp(request);
  const limit = await hit({ key: `ai-cod:${ip}`, max: 30, windowSec: 600 });
  if (!limit.ok) return htmlResponse(messagePageHtml("Please wait", "Too many tries. Please try again in a few minutes."), { status: 429 });
  try {
    const m = await aiPageMerchant(params.shop);
    const url = new URL(request.url);
    const variantId = url.searchParams.get("v") ?? "";
    const pageUrl = aiPageUrl(m, request);
    if (!codOffered(m)) return htmlResponse(messagePageHtml("Cash on Delivery is not available", "Please order with online payment.", pageUrl), { status: 409 });

    const form = await request.formData();
    const step = form.get("step");
    // The details page has a quantity field; the later steps carry it in the URL.
    const formQty = form.get("qty");
    const qty = (formQty !== null ? parseQty(formQty) : null) ?? parseQty(url.searchParams.get("q")) ?? 1;
    const actionUrl = codActionUrl(m, request, variantId, qty);

    if (step === "send") {
      const check = await buyCheck(m, variantId);
      if (!check.ok) return htmlResponse(messagePageHtml(check.title, check.message, pageUrl), { status: check.status });
      const values = readCodFields(form);
      const formPage = (error: string, status: number) => {
        const n = nonce();
        const html = codFormHtml({
          storeName: m.name,
          storeUrl: storeUrlOf(m),
          itemName: check.itemName,
          imageUrl: check.imageUrl,
          price: check.price,
          currency: check.currency,
          qty,
          values,
          actionUrl,
          onlineUrl: onlineUrl(m, request, variantId, qty, "ai_assistant"),
          nonce: n,
          error,
        });
        return htmlResponse(html, { status, scriptNonce: n });
      };
      const sends = await hit({ key: `ai-cod-send:${ip}`, max: 5, windowSec: 600 });
      if (!sends.ok) return formPage("Too many codes were requested. Please try again in a few minutes.", 429);
      const started = await startCodOrder(m, variantId, qty, values, ip);
      if (!started.ok) return formPage(started.message, started.code === "INVALID" || started.code === "INVALID_INPUT" ? 400 : 409);
      log.info("ai cod code sent", { merchantId: m.id, checkout: started.view.checkout_id });
      return codePage(m, started.view, check.itemName, qty, actionUrl);
    }

    if (step === "confirm" || step === "resend") {
      const checkoutId = form.get("checkout");
      if (!isCheckoutId(checkoutId)) return htmlResponse(messagePageHtml("Order request not found", "Please start again from the chat.", pageUrl), { status: 400 });
      const item = await buyCheck(m, variantId, { live: false });
      const itemName = item.ok ? item.itemName : "Your order";
      const code = String(form.get("code") ?? "").replace(/\D/g, "");

      if (step === "confirm" && code.length !== 6) {
        const now = await codCheckoutStep(m, checkoutId, {}, ip);
        return now.ok ? codePage(m, now.view, itemName, qty, actionUrl, { error: "Please type the 6-digit code." }, 400) : endPage(now, pageUrl, actionUrl);
      }
      const r = await codCheckoutStep(m, checkoutId, step === "resend" ? { resend: true } : { code }, ip);
      if (r.ok && r.view.status === "COMPLETED" && r.view.order) {
        log.info("ai cod order placed", { merchantId: m.id, checkout: checkoutId });
        return htmlResponse(codDoneHtml({ storeName: m.name, storeUrl: storeUrlOf(m), orderName: r.view.order.name, totalText: r.view.total_text }));
      }
      if (r.ok) return codePage(m, r.view, itemName, qty, actionUrl, step === "resend" ? { notice: "A new code was sent." } : {});
      if (r.code === "OTP_WRONG" || r.code === "OTP_EXPIRED" || r.code === "RATE_LIMIT" || r.code === "UNAVAILABLE") {
        const now = await codCheckoutStep(m, checkoutId, {}, ip);
        if (now.ok && now.view.status === "AWAITING_CONFIRMATION") return codePage(m, now.view, itemName, qty, actionUrl, { error: r.message }, 400);
      }
      return endPage(r, pageUrl, actionUrl);
    }
    return htmlResponse(messagePageHtml("Something went wrong", "Please start again from the chat.", pageUrl), { status: 400 });
  } catch (err) {
    return failure(err, params.shop);
  }
};

function codePage(
  m: MerchantWithSettings,
  view: CheckoutView,
  itemName: string,
  qty: number,
  actionUrl: string,
  extra: { error?: string; notice?: string } = {},
  status = 200,
) {
  return htmlResponse(
    codCodeHtml({
      storeName: m.name,
      itemName,
      qty,
      totalText: view.total_text,
      breakdown: view.breakdown ?? null,
      sentTo: view.otp?.sent_to ?? null,
      testMode: codTestMode(m),
      checkoutId: view.checkout_id,
      actionUrl,
      ...extra,
    }),
    { status },
  );
}

/** The request cannot go on (expired, too many tries, cancelled): say why and offer a fresh start. */
function endPage(r: CodStep, pageUrl: string, actionUrl: string) {
  const message = r.ok ? "This order request is closed." : r.message;
  return htmlResponse(
    messagePageHtml("Please start again", `${message} Open the Buy link from the chat again, or start here.`, pageUrl, {
      href: actionUrl,
      label: "Start again",
    }),
    { status: 409 },
  );
}

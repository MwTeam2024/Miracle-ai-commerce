import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { MerchantUnavailable } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { buyPageHtml, htmlResponse, messagePageHtml, parseQty } from "../modules/protocols/link/aipage";
import { aiPageMerchant, aiPageUrl, buyCheck, startCheckout } from "../modules/protocols/link/aipage.server";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// /ai/<shop>/buy?v=<variant_id>: the Buy link on the AI page.
//   GET  shows the item with the live price and a quantity. It never creates anything (AI assistants and crawlers
//        open links on their own).
//   POST is the buyer's button: cart + checkout through our tools, then a redirect to the store's checkout.

const MAX_BODY = 2 * 1024;

function unavailable(err: unknown, shop: string | undefined) {
  if (err instanceof MerchantUnavailable) {
    return htmlResponse(messagePageHtml("Store not available", err.message), { status: err.code === "NOT_FOUND" ? 404 : 403 });
  }
  log.error("ai buy page failed", err, { shop });
  return htmlResponse(messagePageHtml("Something went wrong", "Please try again in a minute."), { status: 500 });
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `ai-page:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return htmlResponse(messagePageHtml("Please wait", "Too many requests. Try again in a minute."), { status: 429 });
  try {
    const m = await aiPageMerchant(params.shop);
    const url = new URL(request.url);
    const variantId = url.searchParams.get("v") ?? "";
    const pageUrl = aiPageUrl(m, request);
    const check = await buyCheck(m, variantId);
    if (!check.ok) return htmlResponse(messagePageHtml(check.title, check.message, pageUrl), { status: check.status });
    return htmlResponse(
      buyPageHtml({ ...check.view, qty: parseQty(url.searchParams.get("q")) ?? 1, actionUrl: `${pageUrl}/buy?v=${encodeURIComponent(variantId)}`, backUrl: pageUrl }),
    );
  } catch (err) {
    return unavailable(err, params.shop);
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const ip = clientIp(request);
  const limit = await hit({ key: `ai-buy:${ip}`, max: 20, windowSec: 600 });
  if (!limit.ok) return htmlResponse(messagePageHtml("Please wait", "Too many orders started. Try again in a few minutes."), { status: 429 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("Request too large", { status: 413 });
  try {
    const m = await aiPageMerchant(params.shop);
    const variantId = new URL(request.url).searchParams.get("v") ?? "";
    const pageUrl = aiPageUrl(m, request);
    const qty = parseQty((await request.formData()).get("q"));
    const check = await buyCheck(m, variantId);
    if (!check.ok) return htmlResponse(messagePageHtml(check.title, check.message, pageUrl), { status: check.status });
    const actionUrl = `${pageUrl}/buy?v=${encodeURIComponent(variantId)}`;
    if (qty == null) {
      return htmlResponse(buyPageHtml({ ...check.view, qty: 1, actionUrl, backUrl: pageUrl, error: "Choose a quantity from 1 to 10." }), { status: 400 });
    }
    const started = await startCheckout(m, variantId, qty, ip);
    if (!started.ok) {
      return htmlResponse(buyPageHtml({ ...check.view, qty, actionUrl, backUrl: pageUrl, error: started.message }), { status: 409 });
    }
    return new Response(null, { status: 303, headers: { Location: started.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (err) {
    return unavailable(err, params.shop);
  }
};

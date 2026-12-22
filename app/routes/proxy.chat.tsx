import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { addToCart, cardsFrom, runTurn } from "../modules/agent/agent.server";
import { addMessage, openConversation } from "../modules/agent/conversations.server";
import type { Lang } from "../modules/agent/texts";
import { widgetTexts } from "../modules/agent/widget-texts";
import { hasActivePlan } from "../modules/billing/billing.server";
import { STATES } from "../modules/commerce/india";
import { jsonResponse } from "../modules/gateway/auth.server";
import { assertReachable, loadMerchantByShop, MerchantUnavailable } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { codAvailableFor } from "../modules/payments/otp.server";
import { appProxyClientIp, hitAll, tooManyRequests } from "../modules/security/rate-limit.server";
import { executeTool } from "../modules/tools/registry.server";
import type { ToolContext } from "../modules/tools/types";

// Store chat widget endpoint: https://<store>/apps/miracle-commerce/chat → (Shopify app proxy, signed) → /proxy/chat
//   GET  → widget settings and labels
//   POST → { type: "message", message, conversation_id }        free text, answered by the agent
//          { type: "add_to_cart", variant_id, quantity, conversation_id }
//          { type: "tool", tool, args, conversation_id }         buttons (cart, checkout, OTP), allow-listed tools only

const MAX_BODY = 16 * 1024;

/** Tools the widget buttons may call directly. Everything else goes through the agent. */
const WIDGET_TOOLS = new Set([
  "get_product_details",
  "get_product_variants",
  "get_cart",
  "update_cart",
  "apply_discount",
  "estimate_shipping",
  "create_checkout",
  "confirm_checkout",
  "cancel_checkout",
  "get_store_policies",
  "track_order",
]);

async function storeFor(request: Request) {
  const { session } = await authenticate.public.appProxy(request);
  if (!session) throw new MerchantUnavailable("This chat is not available on this store.", "NOT_FOUND");
  const merchant = await loadMerchantByShop(session.shop);
  return assertReachable(merchant, "own_widget", merchant ? await hasActivePlan(merchant.id) : false);
}

function langOf(setting: string | undefined | null): Lang {
  return setting === "hinglish" ? "hinglish" : "en";
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
    const m = await storeFor(request);
    const s = m.settings!;
    const lang = langOf(s.language);
    return jsonResponse({
      ok: true,
      assistant_name: s.assistantName,
      language: lang,
      country: m.country,
      texts: widgetTexts(lang),
      payment: {
        online: true,
        payment_link: s.onlinePaymentEnabled,
        cod: s.codEnabled && m.country === "IN" && codAvailableFor(s.codOtpMode, m.isDevStore),
      },
      states: STATES,
    });
  } catch (err) {
    if (err instanceof MerchantUnavailable) return jsonResponse({ ok: false, message: err.message });
    throw err;
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  let merchant;
  try {
    merchant = await storeFor(request);
  } catch (err) {
    if (err instanceof MerchantUnavailable) return jsonResponse({ ok: false, message: err.message });
    throw err;
  }
  const lang = langOf(merchant.settings?.language);
  const T = widgetTexts(lang);
  const ip = appProxyClientIp(request);

  const text = await request.text();
  if (text.length > MAX_BODY) return jsonResponse({ ok: false, message: T.error }, 413);
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ ok: false, message: T.error }, 400);
  }

  const base: ToolContext = { surface: "own_widget", channel: "WIDGET", merchantId: merchant.id, ip };
  const conversationId = typeof body?.conversation_id === "string" ? body.conversation_id.slice(0, 80) : null;

  try {
    switch (body?.type) {
      case "message": {
        const limit = await hitAll([
          { key: `chat:${ip}`, max: 20, windowSec: 60 },
          { key: `chat-store:${merchant.id}`, max: 600, windowSec: 60 },
        ]);
        if (!limit.ok) return tooManyRequests(limit, { ok: false, message: T.error });
        const message = String(body.message ?? "").slice(0, 1000);
        const r = await runTurn({ ctx: base, conversationId, message });
        return jsonResponse({ ok: true, conversation_id: r.conversationId, reply: r.reply, cards: r.cards });
      }
      case "add_to_cart": {
        const conv = await openConversation({ conversationId, merchantId: merchant.id, platformKey: "own_widget", channel: "WIDGET" });
        const qty = Math.min(10, Math.max(1, Number(body.quantity ?? 1) || 1));
        const r = await addToCart({ ...base, conversationId: conv.id }, conv.id, merchant.id, String(body.variant_id ?? ""), qty, lang);
        return jsonResponse({ ok: r.cards.length > 0, conversation_id: conv.id, reply: r.reply, cards: r.cards });
      }
      case "tool": {
        const tool = String(body.tool ?? "");
        if (!WIDGET_TOOLS.has(tool)) return jsonResponse({ ok: false, message: T.error }, 400);
        const conv = await openConversation({ conversationId, merchantId: merchant.id, platformKey: "own_widget", channel: "WIDGET" });
        const args = body.args && typeof body.args === "object" ? body.args : {};
        const r = await executeTool(tool, args, { ...base, conversationId: conv.id });
        // Keep the conversation's tool results, so a typed "checkout" or "compare" later knows the context.
        await addMessage(conv.id, "TOOL", JSON.stringify(r.ok ? r.data : { error: r.error }), { name: tool });
        if (!r.ok) {
          return jsonResponse({ ok: false, conversation_id: conv.id, message: r.error.message, code: r.error.code, hint: r.error.hint, details: r.error.details });
        }
        return jsonResponse({ ok: true, conversation_id: conv.id, data: r.data, cards: cardsFrom(tool, r) });
      }
      default:
        return jsonResponse({ ok: false, message: T.error }, 400);
    }
  } catch (err) {
    log.error("widget request failed", err, { type: body?.type, merchantId: merchant.id });
    return jsonResponse({ ok: false, message: T.error }, 500);
  }
};

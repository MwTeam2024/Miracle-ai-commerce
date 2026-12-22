import type { ActionFunctionArgs } from "react-router";
import { runTurn } from "../modules/agent/agent.server";
import { gatewayClient, jsonResponse, unauthorized } from "../modules/gateway/auth.server";
import { storeFromRequest } from "../modules/gateway/store.server";
import { clientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// POST /api/v1/chat — one buyer message to our shopping agent. Body: { message, conversation_id?, language? }.
// Answer: { conversation_id, reply, cards }. Optional header X-Store limits the agent to one store.

export const loader = () => jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405, { Allow: "POST" });

export const action = async ({ request }: ActionFunctionArgs) => {
  const client = gatewayClient(request);
  if (!client) return unauthorized();
  if (request.method !== "POST") return jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405, { Allow: "POST" });
  const store = await storeFromRequest(request);
  if (store instanceof Response) return store;
  const limit = await hit({ key: `api-chat:${client}`, max: 600, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);

  let body: any;
  try {
    const text = await request.text();
    if (text.length > 16 * 1024) return jsonResponse({ error: { code: "INVALID_INPUT", message: "Body too large" } }, 413);
    body = JSON.parse(text || "{}");
  } catch {
    return jsonResponse({ error: { code: "INVALID_INPUT", message: "Body must be JSON" } }, 400);
  }
  const message = String(body?.message ?? "").trim();
  if (!message) return jsonResponse({ error: { code: "INVALID_INPUT", message: "message is required" } }, 400);

  const r = await runTurn({
    ctx: { surface: "api", channel: "API", merchantId: store, ip: clientIp(request), actor: client },
    conversationId: typeof body.conversation_id === "string" ? body.conversation_id : null,
    message,
    lang: body.language === "hinglish" || body.language === "en" ? body.language : null,
  });
  return jsonResponse({ conversation_id: r.conversationId, reply: r.reply, cards: r.cards, mode: r.mode });
};

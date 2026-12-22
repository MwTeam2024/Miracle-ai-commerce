import type { ActionFunctionArgs } from "react-router";
import { gatewayClient, jsonResponse, unauthorized } from "../modules/gateway/auth.server";
import { storeFromRequest } from "../modules/gateway/store.server";
import { clientIp } from "../modules/security/rate-limit.server";
import { executeTool } from "../modules/tools/registry.server";

// POST /api/v1/tools/<name> — run one commerce tool. Body: the tool's arguments (JSON object).
// Optional header X-Store: <shop>.myshopify.com limits the call to one store.

const ERROR_STATUS: Record<string, number> = {
  UNKNOWN_TOOL: 404,
  INVALID_INPUT: 400,
  INVALID: 400,
  NOT_FOUND: 404,
  DENIED: 403,
  RATE_LIMIT: 429,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

export const loader = () => jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405, { Allow: "POST" });

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const client = gatewayClient(request);
  if (!client) return unauthorized();
  if (request.method !== "POST") return jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405, { Allow: "POST" });
  const store = await storeFromRequest(request);
  if (store instanceof Response) return store;
  let args: unknown = {};
  try {
    const text = await request.text();
    if (text.length > 64 * 1024) return jsonResponse({ error: { code: "INVALID_INPUT", message: "Body too large" } }, 413);
    args = text ? JSON.parse(text) : {};
  } catch {
    return jsonResponse({ error: { code: "INVALID_INPUT", message: "Body must be JSON" } }, 400);
  }
  const r = await executeTool(String(params.name ?? ""), args, {
    surface: "api",
    channel: "API",
    merchantId: store,
    ip: clientIp(request),
    actor: client,
    conversationId: request.headers.get("x-conversation-id")?.slice(0, 80) ?? null,
  });
  if (r.ok) return jsonResponse({ data: r.data });
  return jsonResponse({ error: r.error }, ERROR_STATUS[r.error.code] ?? 400);
};

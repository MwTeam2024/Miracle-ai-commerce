import type { ActionFunctionArgs } from "react-router";
import { handleMcp, mcpNotAllowed, mcpOptions } from "../modules/protocols/mcp/server.server";
import { clientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// POST /mcp — our MCP server for all connected stores (ChatGPT app, Claude connector, other agents).
// Each tool checks which stores this surface may show (merchant settings "outside AI assistants").

export const loader = () => mcpNotAllowed();

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return mcpOptions();
  if (request.method !== "POST") return mcpNotAllowed();
  const ip = clientIp(request);
  const limit = await hit({ key: `mcp:${ip}`, max: 300, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);
  return handleMcp(request, { surface: "own_mcp", channel: "MCP", ip });
};

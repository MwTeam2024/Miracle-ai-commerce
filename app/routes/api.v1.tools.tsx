import type { LoaderFunctionArgs } from "react-router";
import { gatewayClient, jsonResponse, unauthorized } from "../modules/gateway/auth.server";
import { toolList } from "../modules/tools/registry.server";

// GET /api/v1/tools — the commerce tools with their JSON Schemas (same tools as the MCP server).

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!gatewayClient(request)) return unauthorized();
  return jsonResponse({ tools: toolList() });
};

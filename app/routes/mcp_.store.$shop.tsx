import type { ActionFunctionArgs } from "react-router";
import { storeMcp } from "../modules/protocols/mcp/endpoints.server";
import { mcpNotAllowed } from "../modules/protocols/mcp/server.server";

// POST /mcp/store/<shop> — MCP server for one store (shop = xyz.myshopify.com or the store's own domain).
// Anyone may search; buyer tools ask for the buyer's login when the store wants it.

export const loader = () => mcpNotAllowed();

export const action = ({ request, params }: ActionFunctionArgs) => storeMcp(request, params.shop);

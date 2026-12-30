import type { ActionFunctionArgs } from "react-router";
import { allStoresMcp } from "../modules/protocols/mcp/endpoints.server";
import { mcpNotAllowed } from "../modules/protocols/mcp/server.server";

// POST /mcp — our MCP server for all listed stores (ChatGPT plugin, Claude connector, other agents).
// Anyone may search; cart, checkout and orders ask for the buyer's login at the store when the store wants it
// (OAuth: docs/07-customers-oauth.md). Each tool also checks the merchant's switches.

export const loader = () => mcpNotAllowed();

export const action = ({ request }: ActionFunctionArgs) => allStoresMcp(request);

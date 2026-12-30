import type { ActionFunctionArgs } from "react-router";
import { allStoresMcp } from "../modules/protocols/mcp/endpoints.server";
import { mcpNotAllowed } from "../modules/protocols/mcp/server.server";

// POST /mcp/secure — the same MCP server as /mcp, but every request needs a token (401 without one), for AI apps
// that start a login only when the server asks for it at connect time (Claude and most MCP clients).

export const loader = () => mcpNotAllowed();

export const action = ({ request }: ActionFunctionArgs) => allStoresMcp(request);

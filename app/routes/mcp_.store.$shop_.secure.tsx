import type { ActionFunctionArgs } from "react-router";
import { storeMcp } from "../modules/protocols/mcp/endpoints.server";
import { mcpNotAllowed } from "../modules/protocols/mcp/server.server";

// POST /mcp/store/<shop>/secure — one store, every request needs the buyer's login (401 without a token).

export const loader = () => mcpNotAllowed();

export const action = ({ request, params }: ActionFunctionArgs) => storeMcp(request, params.shop);

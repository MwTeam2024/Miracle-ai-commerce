import { jsonResponse } from "../modules/gateway/auth.server";
import { agentProfile } from "../modules/protocols/ucp/client.server";

// GET /ucp/agent-profile.json — our UCP agent profile. Stores' UCP servers fetch it when our agent calls them.

export const loader = () => jsonResponse(agentProfile(), 200, { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" });

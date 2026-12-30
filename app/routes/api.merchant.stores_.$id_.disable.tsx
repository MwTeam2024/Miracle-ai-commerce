import type { ActionFunctionArgs } from "react-router";
import { merchantApi, merchantJson, sameStore, setAiShopping } from "../modules/merchants/merchant-api.server";

// POST /api/merchant/stores/:id/disable — AI shopping off for the store (every AI surface). Bearer session token.

export const loader = () => new Response(JSON.stringify({ error: { code: "METHOD", message: "Use POST" } }), { status: 405, headers: { "Content-Type": "application/json", Allow: "POST" } });

export const action = ({ request, params }: ActionFunctionArgs) =>
  merchantApi(request, async (m) => {
    if (request.method !== "POST") return merchantJson(request, { error: { code: "METHOD", message: "Use POST" } }, 405);
    return sameStore(request, m, params.id) ?? setAiShopping(request, m, false);
  });

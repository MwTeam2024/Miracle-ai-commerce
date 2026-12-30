import type { ActionFunctionArgs } from "react-router";
import { merchantApi, merchantJson, sameStore, updateSettings } from "../modules/merchants/merchant-api.server";

// POST /api/merchant/stores/:id/settings {slug?, is_listed?, description?, logo_url?, store_chat?, ai_apps?,
// payment_links?} — fields left out keep their value. Cash on Delivery settings stay in the admin Settings page.

export const loader = () => new Response(JSON.stringify({ error: { code: "METHOD", message: "Use POST" } }), { status: 405, headers: { "Content-Type": "application/json", Allow: "POST" } });

export const action = ({ request, params }: ActionFunctionArgs) =>
  merchantApi(request, async (m) => {
    if (request.method !== "POST") return merchantJson(request, { error: { code: "METHOD", message: "Use POST" } }, 405);
    return sameStore(request, m, params.id) ?? updateSettings(request, m);
  });

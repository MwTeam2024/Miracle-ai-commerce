import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { disconnectStore, merchantApi, merchantJson, sameStore, storeView } from "../modules/merchants/merchant-api.server";

// GET    /api/merchant/stores/:id — store details (addresses, switches, buyer login readiness).
// DELETE /api/merchant/stores/:id — disconnect from AI shopping (see disconnectStore). Bearer session token.

export const loader = ({ request, params }: LoaderFunctionArgs) =>
  merchantApi(request, async (m) => sameStore(request, m, params.id) ?? merchantJson(request, { store: await storeView(m) }));

export const action = ({ request, params }: ActionFunctionArgs) =>
  merchantApi(request, async (m) => {
    if (request.method !== "DELETE") return merchantJson(request, { error: { code: "METHOD", message: "Use GET or DELETE" } }, 405);
    return sameStore(request, m, params.id) ?? disconnectStore(request, m);
  });

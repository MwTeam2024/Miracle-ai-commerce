import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { merchantApi, merchantJson, storeView } from "../modules/merchants/merchant-api.server";

// GET /api/merchant/stores — the merchant's stores (the one the Shopify session token is for). Bearer session token.

export const loader = ({ request }: LoaderFunctionArgs) => merchantApi(request, async (m) => merchantJson(request, { stores: [await storeView(m)] }));

export const action = ({ request }: ActionFunctionArgs) =>
  merchantApi(request, async () => merchantJson(request, { error: { code: "METHOD", message: "Use GET" } }, 405));

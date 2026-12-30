import type { ActionFunctionArgs } from "react-router";
import { storeBuy } from "../modules/marketplace/web.server";

// POST /stores/<slug>/buy (variant, qty) — cart, then the store's own Shopify checkout.

export const action = ({ request, params }: ActionFunctionArgs) => storeBuy(request, params.slug);

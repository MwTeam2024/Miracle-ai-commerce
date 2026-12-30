import type { LoaderFunctionArgs } from "react-router";
import { storeLogin } from "../modules/marketplace/web.server";

// GET /stores/<slug>/login?return=<path> — log in with the buyer's account at this store (Shopify customer login).

export const loader = ({ request, params }: LoaderFunctionArgs) => storeLogin(request, params.slug);

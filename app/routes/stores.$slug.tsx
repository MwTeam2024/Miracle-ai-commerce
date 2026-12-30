import type { LoaderFunctionArgs } from "react-router";
import { storePage } from "../modules/marketplace/web.server";

// GET /stores/<slug>[?q=&page=] — one store's products (open to all); buying may need the buyer's login.

export const loader = ({ request, params }: LoaderFunctionArgs) => storePage(request, params.slug, false);

import type { LoaderFunctionArgs } from "react-router";
import { marketplacePage } from "../modules/marketplace/web.server";

// GET /stores[?q=&page=] — the marketplace: every listed store (active, AI shopping on).

export const loader = ({ request }: LoaderFunctionArgs) => marketplacePage(request);

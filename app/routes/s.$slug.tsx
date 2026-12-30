import type { LoaderFunctionArgs } from "react-router";
import { storePage } from "../modules/marketplace/web.server";

// GET /s/<slug> — the merchant's own link to their store page (works when the store is not listed).

export const loader = ({ request, params }: LoaderFunctionArgs) => storePage(request, params.slug, true);

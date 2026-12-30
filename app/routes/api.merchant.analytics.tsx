import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { analytics, merchantApi, merchantJson } from "../modules/merchants/merchant-api.server";

// GET /api/merchant/analytics[?days=30] — AI shopping numbers for the token's store (1 to 90 days). Bearer session token.

export const loader = ({ request }: LoaderFunctionArgs) => merchantApi(request, (m) => analytics(request, m));

export const action = ({ request }: ActionFunctionArgs) =>
  merchantApi(request, async () => merchantJson(request, { error: { code: "METHOD", message: "Use GET" } }, 405));

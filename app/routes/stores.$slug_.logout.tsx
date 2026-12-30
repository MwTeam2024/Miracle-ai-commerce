import type { ActionFunctionArgs } from "react-router";
import { storeLogout } from "../modules/marketplace/web.server";

// POST /stores/<slug>/logout — ends this browser's session at this store.

export const action = ({ request, params }: ActionFunctionArgs) => storeLogout(request, params.slug);

import type { LoaderFunctionArgs } from "react-router";
import { MerchantUnavailable } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { aiPageHtml, htmlResponse, messagePageHtml, parsePage } from "../modules/protocols/link/aipage";
import { aiPageData, aiPageMerchant, aiPageUrl } from "../modules/protocols/link/aipage.server";
import { clientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// GET /ai/<shop>[?page=N]: the store's products for any AI assistant that reads a link (ChatGPT, Gemini, Claude...).
// No plugin or MCP. Every product has Buy links to /ai/<shop>/buy. Text version: /ai/<shop>/llms.txt.

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `ai-page:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);
  try {
    const m = await aiPageMerchant(params.shop);
    const data = await aiPageData(m, parsePage(new URL(request.url).searchParams.get("page")), aiPageUrl(m, request));
    return htmlResponse(aiPageHtml(data), { cacheSeconds: 120 });
  } catch (err) {
    if (err instanceof MerchantUnavailable) {
      return htmlResponse(messagePageHtml("Store not available", err.message), { status: err.code === "NOT_FOUND" ? 404 : 403 });
    }
    log.error("ai page failed", err, { shop: params.shop });
    return htmlResponse(messagePageHtml("Something went wrong", "Please try again in a minute."), { status: 500 });
  }
};

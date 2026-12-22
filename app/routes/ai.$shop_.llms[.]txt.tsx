import type { LoaderFunctionArgs } from "react-router";
import { MerchantUnavailable } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import { aiPageText, parsePage } from "../modules/protocols/link/aipage";
import { aiPageData, aiPageMerchant, aiPageUrl } from "../modules/protocols/link/aipage.server";
import { clientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// GET /ai/<shop>/llms.txt[?page=N]: the AI page (/ai/<shop>) as plain text (Markdown) for AI assistants.

const text = (body: string, status = 200, cacheSeconds = 0) =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cacheSeconds ? `public, max-age=${cacheSeconds}` : "no-store",
      "X-Robots-Tag": "noindex",
      "X-Content-Type-Options": "nosniff",
    },
  });

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `ai-page:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);
  try {
    const m = await aiPageMerchant(params.shop);
    const data = await aiPageData(m, parsePage(new URL(request.url).searchParams.get("page")), aiPageUrl(m, request));
    return text(aiPageText(data), 200, 120);
  } catch (err) {
    if (err instanceof MerchantUnavailable) return text(`${err.message}\n`, err.code === "NOT_FOUND" ? 404 : 403);
    log.error("ai page text failed", err, { shop: params.shop });
    return text("Something went wrong. Please try again in a minute.\n", 500);
  }
};

import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { codPageHtml } from "../modules/commerce/cod-verify";
import {
  codPageData,
  decideCodVerification,
} from "../modules/commerce/cod-verify.server";
import { log } from "../modules/observability/log.server";
import {
  htmlResponse,
  messagePageHtml,
} from "../modules/protocols/link/aipage";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// /cod/<token>: the link in the buyer's SMS to confirm a Cash on Delivery order from the store's checkout.
//   GET  shows the order and two buttons. It never changes anything (messaging apps open links to build previews).
//   POST is the buyer's button: confirm or cancel, once.

const notFound = () =>
  htmlResponse(
    messagePageHtml(
      "Link not valid",
      "This confirmation link is not valid. Please check the SMS or contact the store.",
    ),
    { status: 404 },
  );

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limit = await hit({
    key: `cod-page:${clientIp(request)}`,
    max: 60,
    windowSec: 60,
  });
  if (!limit.ok)
    return htmlResponse(
      messagePageHtml(
        "Please wait",
        "Too many requests. Try again in a minute.",
      ),
      { status: 429 },
    );
  try {
    const data = await codPageData(
      String(params.token ?? ""),
      new URL(request.url).pathname,
    );
    return data ? htmlResponse(codPageHtml(data)) : notFound();
  } catch (err) {
    log.error("cod page failed", err);
    return htmlResponse(
      messagePageHtml("Something went wrong", "Please try again in a minute."),
      { status: 500 },
    );
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method !== "POST")
    return new Response("Method not allowed", { status: 405 });
  const limit = await hit({
    key: `cod-decide:${clientIp(request)}`,
    max: 20,
    windowSec: 600,
  });
  if (!limit.ok)
    return htmlResponse(
      messagePageHtml(
        "Please wait",
        "Too many requests. Try again in a few minutes.",
      ),
      { status: 429 },
    );
  if (Number(request.headers.get("content-length") ?? 0) > 1024)
    return new Response("Request too large", { status: 413 });
  try {
    const decision = String((await request.formData()).get("decision") ?? "");
    if (decision !== "confirm" && decision !== "decline") return notFound();
    const data = await decideCodVerification(
      String(params.token ?? ""),
      decision,
      new URL(request.url).pathname,
    );
    return data ? htmlResponse(codPageHtml(data)) : notFound();
  } catch (err) {
    log.error("cod decision failed", err);
    return htmlResponse(
      messagePageHtml("Something went wrong", "Please try again in a minute."),
      { status: 500 },
    );
  }
};

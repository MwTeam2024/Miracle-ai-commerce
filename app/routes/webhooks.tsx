import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { defaultIntakeDeps, receiveWebhook } from "../modules/shopify/webhooks.server";

// One endpoint for every webhook topic in shopify.app.miracle-ai-commerce.toml.
// authenticate.webhook checks the HMAC and answers 401 itself when it is wrong.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, webhookId, apiVersion, payload } = await authenticate.webhook(request);
  const result = await receiveWebhook({ shop, topic, webhookId, apiVersion, payload }, defaultIntakeDeps());
  return new Response(null, { status: 200, headers: { "X-Webhook-Result": result } });
};

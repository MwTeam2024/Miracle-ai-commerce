// Cash on Delivery started in an outside AI app (MCP): the buyer types the 6-digit code on our own page
// (routes/ai.$shop_.confirm.tsx), never in the chat. The code is the buyer's purchase authorisation, so the assistant
// must not handle it, and AI apps stop tool calls that carry one-time codes (seen in ChatGPT on 2026-12-30).

export function codConfirmUrl(appUrl: string, shopDomain: string, checkoutId: string): string {
  return `${appUrl}/ai/${shopDomain}/confirm?checkout=${encodeURIComponent(checkoutId)}`;
}

export function codConfirmPrompt(confirmUrl: string) {
  return {
    confirm_url: confirmUrl,
    next_step:
      "Give the buyer confirm_url as a link. They type the 6-digit code on that page and place the order there. " +
      "Never ask for the code in the chat and never send it to a tool. When the buyer says they are done, call " +
      "confirm_checkout with only checkout_id to read the order number.",
  };
}

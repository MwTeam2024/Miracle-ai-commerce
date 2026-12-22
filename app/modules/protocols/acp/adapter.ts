// ACP (Agentic Commerce Protocol, OpenAI + Stripe). Interface only, by decision in docs/01-research.md:
// the spec is still maintained (snapshot 2026-04-17), but its main consumer, ChatGPT Instant Checkout, was
// wound down in March 2026, and no platform accepts ACP checkouts from us. When one does, implement this
// interface against the commerce module (carts/checkouts stay in Shopify; payment tokens never reach our DB).

export type AcpLineItem = { id: string; quantity: number };
export type AcpBuyer = { email?: string; phone?: string; name?: string };
export type AcpAddress = { line1: string; city: string; state?: string; postal_code: string; country: string };

export type AcpCheckoutSession = {
  id: string;
  status: "not_ready_for_payment" | "ready_for_payment" | "completed" | "canceled";
  currency: string;
  line_items: { id: string; quantity: number; total: number }[];
  totals: { type: string; amount: number }[];
  messages?: { type: "info" | "error"; content: string }[];
  links?: { type: string; url: string }[];
};

export interface AcpAdapter {
  readonly enabled: boolean;
  createCheckoutSession(input: { items: AcpLineItem[]; buyer?: AcpBuyer; fulfillment_address?: AcpAddress }): Promise<AcpCheckoutSession>;
  updateCheckoutSession(id: string, input: { items?: AcpLineItem[]; fulfillment_address?: AcpAddress; fulfillment_option_id?: string }): Promise<AcpCheckoutSession>;
  /** payment_data carries a delegated payment token from the platform's PSP; it is passed on, never stored. */
  completeCheckoutSession(id: string, input: { buyer?: AcpBuyer; payment_data: { token: string; provider: string } }): Promise<AcpCheckoutSession>;
  cancelCheckoutSession(id: string): Promise<AcpCheckoutSession>;
}

export class AcpNotEnabled extends Error {
  constructor() {
    super("ACP checkout is not enabled: no AI platform accepts ACP checkouts from this app (see docs/01-research.md).");
  }
}

const notEnabled = async (): Promise<never> => {
  throw new AcpNotEnabled();
};

export const acpAdapter: AcpAdapter = {
  enabled: false,
  createCheckoutSession: notEnabled,
  updateCheckoutSession: notEnabled,
  completeCheckoutSession: notEnabled,
  cancelCheckoutSession: notEnabled,
};

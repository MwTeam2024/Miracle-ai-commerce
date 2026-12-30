// Errors a buyer surface may show. `message` is safe for buyers; `hint` tells an AI agent what to send instead.
// Anything else (Shopify errors, bugs) is logged and shown as a generic message.

export type CommerceErrorCode =
  | "NOT_FOUND"
  | "INVALID"
  | "DENIED"
  | "OUT_OF_STOCK"
  | "PRICE_CHANGED"
  | "LIMIT"
  | "EXPIRED"
  | "UNAVAILABLE"
  | "PAYMENT_OFF"
  | "NEEDS_CONFIRMATION"
  | "OTP_WRONG"
  | "OTP_EXPIRED"
  | "OTP_LIMIT"
  | "CANNOT_CANCEL"
  | "AUTH_REQUIRED"; // the buyer must log in to the store first (MCP: the AI app shows its login)

export class CommerceError extends Error {
  constructor(
    public code: CommerceErrorCode,
    public publicMessage: string,
    public hint?: string,
    public details?: Record<string, unknown>,
  ) {
    super(`${code}: ${publicMessage}`);
  }
}

export const isCommerceError = (e: unknown): e is CommerceError => e instanceof CommerceError;

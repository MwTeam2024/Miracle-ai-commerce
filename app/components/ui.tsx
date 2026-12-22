// Small shared pieces for the admin pages (Polaris web components).

export type Tone = "success" | "warning" | "critical" | "info" | "neutral" | "caution";

const STATUS_TONE: Record<string, Tone> = {
  ACTIVE: "success",
  INSTALLING: "info",
  PAUSED: "warning",
  UNINSTALLED: "critical",
  SUCCEEDED: "success",
  RUNNING: "info",
  PROCESSING: "info",
  FAILED: "critical",
  NOT_CHECKED: "neutral",
  NATIVE_SHOPIFY: "success",
  NEEDS_MERCHANT_ACTION: "warning",
  NEEDS_OUR_REVIEW: "caution",
  NOT_IN_REGION: "neutral",
  UNSUPPORTED: "neutral",
  ERROR: "critical",
  DISABLED: "neutral",
  OPEN: "info",
  CHECKOUT_CREATED: "info",
  CONVERTED: "success",
  ABANDONED: "neutral",
  EXPIRED: "neutral",
  CREATED: "info",
  AWAITING_CONFIRMATION: "warning",
  CONFIRMED: "success",
  NO_PHONE: "caution",
  HANDED_OFF: "info",
  COMPLETED: "success",
  CANCELLED: "neutral",
  PENDING: "info",
  COD_PENDING: "warning",
  AUTHORIZED: "info",
  PAID: "success",
  PARTIALLY_REFUNDED: "warning",
  REFUNDED: "neutral",
  VOIDED: "neutral",
  DECLINED: "critical",
  FROZEN: "warning",
  OK: "success",
  DENIED: "warning",
  INVALID: "warning",
  high: "critical",
  medium: "warning",
  low: "neutral",
};

export const label = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replace(/_/g, " ");

export const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "-");

export function Badge({ status, text }: { status: string; text?: string }) {
  return <s-badge tone={STATUS_TONE[status] ?? "neutral"}>{text ?? label(status)}</s-badge>;
}

export function Stat({ label: name, value, help }: { label: string; value: number | string; help?: string }) {
  return (
    <s-stack gap="small-200">
      <s-text color="subdued">{name}</s-text>
      <s-heading>{typeof value === "number" ? value.toLocaleString() : value}</s-heading>
      {help ? <s-text color="subdued">{help}</s-text> : null}
    </s-stack>
  );
}

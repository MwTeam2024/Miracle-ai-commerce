// Money as strings with two decimals (Prisma Decimal → string) and display text.

export function toAmount(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(typeof v === "object" ? String(v) : v);
  return Number.isFinite(n) ? n : null;
}

export function formatMoney(amount: unknown, currency: string): string {
  const n = toAmount(amount);
  if (n === null) return "";
  const cur = /^[A-Z]{3}$/.test(currency) ? currency : "USD";
  const whole = Math.abs(n - Math.round(n)) < 0.005;
  try {
    return new Intl.NumberFormat(cur === "INR" ? "en-IN" : "en", {
      style: "currency",
      currency: cur,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    return `${cur} ${n.toFixed(2)}`;
  }
}

export function sameMoney(a: unknown, b: unknown): boolean {
  const x = toAmount(a);
  const y = toAmount(b);
  return x !== null && y !== null && Math.abs(x - y) < 0.005;
}

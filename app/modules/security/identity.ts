import { randomBytes } from "node:crypto";

// Buyer identifiers are hashed before they are stored (see crypto.server.ts hashIdentifier).
// The same person must always give the same hash, so values are normalised first.

/**
 * Phone number as digits with country code. Indian numbers without a country code
 * (10 digits starting 6-9, or 0 + 10 digits) get 91. Returns null for anything that is not a phone number.
 */
export function canonicalPhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits.slice(1))) return `91${digits.slice(1)}`;
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

/** Indian mobile number (10 digits starting 6-9), with or without +91 / 0. */
export function indianMobile(raw: unknown): string | null {
  const p = canonicalPhone(raw);
  if (!p || !p.startsWith("91") || p.length !== 12 || !/^[6-9]/.test(p.slice(2))) return null;
  return p.slice(2);
}

export function canonicalEmail(raw: unknown): string | null {
  const e = String(raw ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** "+91 ******3210" */
export function maskPhone(canonical: string): string {
  const cc = canonical.length > 10 ? `+${canonical.slice(0, canonical.length - 10)} ` : "";
  return `${cc}******${canonical.slice(-4)}`;
}

/** Unguessable id for objects that act as a bearer capability (carts, checkouts handed to agents). */
export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(18).toString("base64url")}`;
}

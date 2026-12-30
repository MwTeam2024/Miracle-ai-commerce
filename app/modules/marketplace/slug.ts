// Public store addresses: /stores/<slug> (marketplace) and /s/<slug> (the merchant's own link).

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Words that are pages of ours, never a store. */
const RESERVED = new Set(["api", "app", "admin", "auth", "login", "logout", "new", "search", "stores", "s", "mcp", "oauth", "www", "help", "about"]);

/** Default slug: the myshopify handle ("my-store" from my-store.myshopify.com). Unique like the domain. */
export function slugFromShop(shopDomain: string): string {
  return shopDomain.toLowerCase().split(".")[0].replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "store";
}

/** Null when the merchant's chosen slug is fine, else the reason. */
export function slugProblem(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (s.length < 3 || s.length > 63) return "Use 3 to 63 characters.";
  if (!SLUG_RE.test(s) || s.includes("--")) return "Use lowercase letters, numbers and single hyphens (not at the start or end).";
  if (RESERVED.has(s)) return "That address is reserved. Choose another one.";
  return null;
}

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

/** https image URL for the marketplace, or null. */
export function cleanLogoUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && s.length <= 500 ? u.toString() : null;
  } catch {
    return null;
  }
}

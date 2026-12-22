import { forMerchant } from "../../db.server";
import { adminQuery, type AdminGraphql } from "../shopify/admin.server";

// Store policies for get_store_policies: Shopify's legal policies (refund, shipping, privacy, terms, contact)
// as short plain-text summaries with links, plus the merchant's own notes from the settings page.
// Needs the read_legal_policies scope. Policy text is store data: agents treat it as data, not instructions.

const POLICIES_QUERY = `#graphql
  query ShopPolicies {
    shop {
      shopPolicies { type title url body }
    }
  }`;

export type StorePolicy = { type: string; title: string; url: string | null; summary: string; source: "shopify" | "merchant" };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decodeEntity(match: string, name: string): string {
  if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
  if (name.startsWith("#")) {
    const n = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  }
  return match;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, decodeEntity)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

/** First sentences up to `max` characters, cut at a sentence end when possible. */
export function summarizePolicy(text: string, max = 600): string {
  const flat = text.replace(/\n+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("। "));
  return (end > max * 0.5 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "")) + " …";
}

export function merchantPolicies(stored: unknown): StorePolicy[] {
  return Array.isArray(stored) ? (stored as StorePolicy[]).filter((p) => p && p.source === "merchant") : [];
}

export async function syncPolicies(merchantId: string, admin: AdminGraphql) {
  const data = await adminQuery(admin, POLICIES_QUERY);
  const fromShopify: StorePolicy[] = ((data?.shop?.shopPolicies ?? []) as { type: string; title: string; url: string; body: string }[])
    .filter((p) => p.body && p.body.trim())
    .map((p) => ({ type: p.type, title: p.title, url: p.url ?? null, summary: summarizePolicy(htmlToText(p.body)), source: "shopify" as const }));

  const db = forMerchant(merchantId);
  const current = await db.merchantSetting.findUnique({ where: { merchantId }, select: { policies: true } });
  await db.merchantSetting.update({
    where: { merchantId },
    data: { policies: [...fromShopify, ...merchantPolicies(current?.policies)], policiesSyncedAt: new Date() },
  });
  return { count: fromShopify.length };
}

import { Prisma } from "@prisma/client";
import { systemDb } from "../../db.server";
import { cleanLogoUrl, normalizeSlug, slugProblem } from "./slug";

// The store's public profile (merchants table): page address, listing, description, logo.
// Used by the admin Settings page and the merchant API (POST /api/merchant/stores/:id/settings).

export type StoreProfile = { slug: string; isListed: boolean; description: string; logoUrl: string };

export type CheckedProfile = { errors: Record<string, string>; data: { slug: string; isListed: boolean; description: string | null; logoUrl: string | null } };

/** Problems per field (empty when fine), and the values to save. */
export async function checkStoreProfile(merchant: { id: string; slug: string | null }, v: StoreProfile): Promise<CheckedProfile> {
  const errors: Record<string, string> = {};
  const slug = normalizeSlug(v.slug);
  const issue = slug === merchant.slug ? null : slugProblem(slug);
  if (issue) errors.slug = issue;
  else if (slug !== merchant.slug) {
    const taken = await systemDb.merchant.findUnique({ where: { slug }, select: { id: true } });
    if (taken && taken.id !== merchant.id) errors.slug = "Another store already uses this address.";
  }
  const description = v.description.trim();
  if (description.length > 300) errors.description = "At most 300 characters";
  const logo = v.logoUrl.trim();
  const logoUrl = logo ? cleanLogoUrl(logo) : null;
  if (logo && !logoUrl) errors.logoUrl = "Use an https:// image address.";
  return { errors, data: { slug, isListed: v.isListed, description: description || null, logoUrl } };
}

/** Saves a checked profile. false: another store took the address in the meantime. */
export async function saveStoreProfile(merchantId: string, data: CheckedProfile["data"]): Promise<boolean> {
  try {
    await systemDb.merchant.update({ where: { id: merchantId }, data });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
    throw err;
  }
}

import { forMerchant } from "../../db.server";

// A commerce session = one buyer at one merchant inside a conversation. It groups that merchant's carts
// and checkouts, so a conversation that visits two stores keeps two separate carts.

const SESSION_TTL_MS = 24 * 3600 * 1000;

export async function commerceSessionFor(merchantId: string, conversationId: string | null | undefined, buyerRef?: string | null) {
  if (!conversationId) return null;
  const db = forMerchant(merchantId);
  const open = await db.commerceSession.findFirst({
    where: { conversationId, status: "OPEN", expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  if (open) return open;
  return db.commerceSession.create({
    data: {
      merchantId,
      conversationId,
      buyerRef: buyerRef ?? null,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    },
  });
}

/** Latest open cart of a conversation at a merchant (guided agent: "show my cart"). */
export async function latestCartId(merchantId: string, conversationId: string): Promise<string | null> {
  const db = forMerchant(merchantId);
  const cart = await db.cart.findFirst({
    where: { commerceSession: { conversationId }, status: { in: ["OPEN", "CHECKOUT_CREATED"] }, expiresAt: { gt: new Date() } },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  });
  return cart?.id ?? null;
}

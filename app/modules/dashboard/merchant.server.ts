import { forMerchant, systemDb } from "../../db.server";
import { authenticate } from "../../shopify.server";

// Every admin page: authenticate the Shopify admin session, then load our merchant row.
// Pages only use forMerchant(merchant.id), so one store never sees another store's rows.

export async function requireMerchant(request: Request) {
  const { session, admin, redirect } = await authenticate.admin(request);
  const merchant = await systemDb.merchant.findUnique({ where: { shopDomain: session.shop }, include: { settings: true } });
  return { session, admin, redirect, merchant, db: merchant ? forMerchant(merchant.id) : null };
}

export async function auditMerchantAction(merchantId: string, action: string, metadata?: Record<string, unknown>, actorId?: string | null) {
  await forMerchant(merchantId).auditLog.create({
    data: { merchantId, actorType: "MERCHANT_USER", actorId: actorId ?? null, action, metadata: (metadata ?? undefined) as any },
  });
}

import { forMerchant, systemDb } from "../../db.server";
import { hashIdentifier } from "../security/crypto.server";
import { canonicalEmail, canonicalPhone } from "../security/identity";

// Uninstall, scope changes and the GDPR topics.

/** Ends every buyer login and AI app connection at the store (operations for one transaction). */
export function revokeBuyerAccess(merchantId: string, now = new Date()) {
  return [
    systemDb.oAuthToken.updateMany({ where: { merchantId, revokedAt: null }, data: { revokedAt: now } }),
    systemDb.storeConnection.updateMany({ where: { merchantId, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: now } }),
    systemDb.customerSession.updateMany({ where: { merchantId, status: "ACTIVE" }, data: { status: "REVOKED", shopifyTokenEnc: null } }),
  ];
}

/** app/uninstalled: switch every surface off now; data stays until shop/redact (Shopify sends it 48 hours later). */
export async function uninstallMerchant(merchantId: string, shop: string) {
  const now = new Date();
  await systemDb.$transaction([
    systemDb.merchant.update({
      where: { id: merchantId },
      data: { status: "UNINSTALLED", uninstalledAt: now, dataDeleteAfter: new Date(now.getTime() + 48 * 3600 * 1000) },
    }),
    // Tokens are revoked by Shopify on uninstall; remove our copies.
    systemDb.shopifyCredential.deleteMany({ where: { merchantId } }),
    // Buyer logins and AI app connections for this store end now (rows go with shop/redact).
    ...revokeBuyerAccess(merchantId, now),
    systemDb.auditLog.create({
      data: { merchantId, actorType: "SHOPIFY", action: "merchant.uninstall", targetType: "shop", targetId: shop },
    }),
  ]);
}

/** app/scopes_update: keep the stored scope in step with what the merchant granted. */
export async function updateScopes(merchantId: string, current: unknown) {
  if (!Array.isArray(current)) return;
  await forMerchant(merchantId).shopifyCredential.updateMany({
    where: { kind: { in: ["OFFLINE_SESSION", "ONLINE_SESSION"] } },
    data: { scope: current.map(String).join(",") },
  });
}

/** shop/redact: delete everything we hold for the shop (rows cascade from merchants). */
export async function shopRedact(merchantId: string, shop: string) {
  const merchant = await systemDb.merchant.findUnique({ where: { id: merchantId }, select: { status: true } });
  if (!merchant) return { deleted: false, reason: "Already deleted" };
  if (merchant.status !== "UNINSTALLED" && merchant.status !== "DELETED") {
    return { deleted: false, reason: `Merchant is ${merchant.status} (re-installed), not deleting` };
  }
  await systemDb.merchant.delete({ where: { id: merchantId } });
  await systemDb.auditLog.create({
    data: { merchantId: null, actorType: "SHOPIFY", action: "merchant.redact", targetType: "shop", targetId: shop },
  });
  return { deleted: true };
}

type CustomerPayload = {
  customer?: { id?: number; email?: string | null; phone?: string | null };
  orders_to_redact?: number[];
  orders_requested?: number[];
  data_request?: { id?: number };
};

/** What we hold for one buyer: orders and checkouts by phone/email hash or order id, conversations by buyer ref. */
async function findBuyerRows(merchantId: string, payload: CustomerPayload, orderIds: number[]) {
  const db = forMerchant(merchantId);
  // Same normalisation as when the hashes were made (security/identity.ts).
  const phone = canonicalPhone(payload.customer?.phone);
  const email = canonicalEmail(payload.customer?.email);
  const phoneHash = phone ? await hashIdentifier(phone) : undefined;
  const emailHash = email ? await hashIdentifier(email) : undefined;
  const orderWhere = [
    ...(orderIds.length ? [{ shopifyOrderId: { in: orderIds.map((id) => BigInt(id)) } }] : []),
    ...(phoneHash ? [{ buyerPhoneHash: phoneHash }] : []),
    ...(emailHash ? [{ buyerEmailHash: emailHash }] : []),
  ];
  const orders = orderWhere.length
    ? await db.order.findMany({ where: { OR: orderWhere }, select: { id: true, checkoutId: true } })
    : [];
  const checkoutIds = orders.map((o) => o.checkoutId).filter((id): id is string => Boolean(id));
  const checkouts = !phoneHash && !checkoutIds.length ? [] : await db.checkout.findMany({
    where: {
      OR: [
        ...(phoneHash ? [{ buyerPhoneHash: phoneHash }] : []),
        ...(checkoutIds.length ? [{ id: { in: checkoutIds } }] : []),
      ],
    },
    select: { id: true },
  });
  const conversations = phoneHash
    ? await db.conversation.findMany({ where: { buyerRef: phoneHash }, select: { id: true } })
    : [];
  // The buyer's login account at this store (by Shopify customer id, or by email hash).
  const gid = payload.customer?.id != null ? `gid://shopify/Customer/${payload.customer.id}` : null;
  const accountWhere = [...(gid ? [{ shopifyCustomerGid: gid }] : []), ...(emailHash ? [{ emailHash }] : [])];
  const accounts = accountWhere.length
    ? await db.storeCustomerAccount.findMany({ where: { OR: accountWhere }, select: { id: true, customerId: true } })
    : [];
  return { db, orders, checkouts, conversations, accounts };
}

/**
 * customers/data_request: Shopify asks what we store about a buyer. We keep no names or emails; COD
 * details are encrypted and deleted after the order. We record what was found so the merchant can be told.
 */
export async function customersDataRequest(merchantId: string, payload: CustomerPayload) {
  const found = await findBuyerRows(merchantId, payload, payload.orders_requested ?? []);
  await found.db.auditLog.create({
    data: {
      merchantId,
      actorType: "SHOPIFY",
      action: "customer.data_request",
      targetType: "data_request",
      targetId: payload.data_request?.id != null ? String(payload.data_request.id) : null,
      metadata: {
        orders: found.orders.length,
        checkouts: found.checkouts.length,
        conversations: found.conversations.length,
        accounts: found.accounts.length,
      },
    },
  });
}

/** customers/redact: remove the buyer's personal data from orders and checkouts and delete their conversations. */
export async function customersRedact(merchantId: string, payload: CustomerPayload) {
  const found = await findBuyerRows(merchantId, payload, payload.orders_to_redact ?? []);
  const { db } = found;
  if (found.orders.length) {
    await db.order.updateMany({
      where: { id: { in: found.orders.map((o) => o.id) } },
      data: { buyerPhoneHash: null, buyerEmailHash: null },
    });
  }
  if (found.checkouts.length) {
    await db.checkout.updateMany({
      where: { id: { in: found.checkouts.map((c) => c.id) } },
      data: { buyerDataEnc: null, buyerPhoneHash: null, otpHash: null, otpTestCodeEnc: null, otpExpiresAt: null },
    });
  }
  if (found.conversations.length) {
    await db.conversation.deleteMany({ where: { id: { in: found.conversations.map((c) => c.id) } } });
  }
  if (found.accounts.length) {
    const customerIds = found.accounts.map((a) => a.customerId);
    // Connections (with their codes and tokens) and the account (with its sessions) at this store.
    await db.storeConnection.deleteMany({ where: { customerId: { in: customerIds } } });
    await db.storeCustomerAccount.deleteMany({ where: { id: { in: found.accounts.map((a) => a.id) } } });
    // A buyer with no account left anywhere is deleted (their carts and checkouts keep no link to them).
    await systemDb.customer.deleteMany({ where: { id: { in: customerIds }, accounts: { none: {} } } });
  }
  await db.auditLog.create({
    data: {
      merchantId,
      actorType: "SHOPIFY",
      action: "customer.redact",
      metadata: { orders: found.orders.length, checkouts: found.checkouts.length, conversations: found.conversations.length, accounts: found.accounts.length },
    },
  });
}

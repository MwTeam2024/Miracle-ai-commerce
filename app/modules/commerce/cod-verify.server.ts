import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { appUrl } from "../../env.server";
import { formatMoney } from "../catalog/money";
import {
  adminFor,
  loadMerchant,
  type MerchantWithSettings,
} from "../merchants/access.server";
import { log } from "../observability/log.server";
import { smsSender } from "../payments/otp.server";
import { decrypt, encrypt, hashIdentifier } from "../security/crypto.server";
import { indianMobile } from "../security/identity";
import {
  adminQuery,
  assertNoUserErrors,
  type AdminGraphql,
} from "../shopify/admin.server";
import { toGid } from "../shopify/gid";
import {
  COD_TAGS,
  codSmsText,
  isCodGateway,
  isTokenShape,
  tokenHash,
  type CodPageInput,
} from "./cod-verify";

// Cash on Delivery orders placed on the store's own checkout (from any source, also buyers sent by ChatGPT or other AI
// apps) are confirmed by the buyer before the store ships them: a link goes to the buyer's mobile, the buyer opens it
// and confirms or cancels. Shopify's checkout has no such step itself.
//
// Start: orders/create webhook (job "cod-verify"), plus a sweep of recent orders every 15 minutes in case a webhook
// was missed. Development stores in "test" mode send no SMS: the link is shown in the app admin instead.

const ATTR_CHECKOUT = "_miracle_checkout"; // our own COD orders were confirmed by a code already
const SWEEP_HOURS = 3;
const linkAad = (id: string) => `${id}:cod-link`;

const ORDER_FOR_COD = `#graphql
  query CodOrder($id: ID!) {
    order(id: $id) {
      id
      name
      cancelledAt
      displayFinancialStatus
      paymentGatewayNames
      totalPriceSet { shopMoney { amount currencyCode } }
      phone
      shippingAddress { phone }
      billingAddress { phone }
      customAttributes { key value }
    }
  }`;

const ORDER_ITEMS = `#graphql
  query CodOrderItems($id: ID!) {
    order(id: $id) { lineItems(first: 20) { nodes { title variantTitle quantity } } }
  }`;

const RECENT_ORDERS = `#graphql
  query RecentOrders($query: String!) {
    orders(first: 25, sortKey: CREATED_AT, reverse: true, query: $query) {
      nodes { legacyResourceId cancelledAt paymentGatewayNames }
    }
  }`;

const TAGS_ADD = `#graphql
  mutation CodTagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`;
const TAGS_REMOVE = `#graphql
  mutation CodTagsRemove($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { field message } } }`;
const ORDER_CANCEL = `#graphql
  mutation CodOrderCancel($orderId: ID!, $reason: OrderCancelReason!, $staffNote: String) {
    orderCancel(orderId: $orderId, reason: $reason, restock: true, notifyCustomer: true, staffNote: $staffNote) {
      orderCancelUserErrors { field message }
    }
  }`;

type Outcome = {
  status: "started" | "skipped";
  reason?: string;
  verificationId?: string;
};

/** Tags and cancellation need write_orders; without it the confirmation still works and we log the gap. */
async function retag(
  admin: AdminGraphql,
  orderGid: string,
  add: string[],
  remove: string[] = [],
) {
  try {
    if (remove.length)
      assertNoUserErrors(
        "tagsRemove",
        (await adminQuery(admin, TAGS_REMOVE, { id: orderGid, tags: remove }))
          .tagsRemove?.userErrors,
      );
    if (add.length)
      assertNoUserErrors(
        "tagsAdd",
        (await adminQuery(admin, TAGS_ADD, { id: orderGid, tags: add })).tagsAdd
          ?.userErrors,
      );
  } catch (err) {
    log.warn("COD order tags not updated (write_orders granted?)", {
      error: String(err),
    });
  }
}

async function cancelOrder(
  admin: AdminGraphql,
  orderGid: string,
  reason: "CUSTOMER" | "OTHER",
  staffNote: string,
) {
  try {
    const r = await adminQuery(admin, ORDER_CANCEL, {
      orderId: orderGid,
      reason,
      staffNote,
    });
    assertNoUserErrors("orderCancel", r.orderCancel?.orderCancelUserErrors);
    return true;
  } catch (err) {
    log.warn("COD order not cancelled", { error: String(err) });
    return false;
  }
}

async function audit(
  merchantId: string,
  action: string,
  id: string,
  metadata: Record<string, unknown>,
) {
  await forMerchant(merchantId).auditLog.create({
    data: {
      merchantId,
      actorType: "SYSTEM",
      action,
      targetType: "cod_verification",
      targetId: id,
      metadata: metadata as any,
    },
  });
}

function deliveryMode(m: MerchantWithSettings): "test" | "sms" | null {
  if (m.settings?.codOtpMode === "test") return m.isDevStore ? "test" : null;
  return smsSender()?.sendText ? "sms" : null;
}

/** Can this store send confirmation links? (Settings page check.) */
export function codVerifyDeliveryReady(
  m: MerchantWithSettings,
  mode: string,
): boolean {
  return mode === "test" ? m.isDevStore : Boolean(smsSender()?.sendText);
}

/** orders/create (or the sweep): start the confirmation for a COD order from the store's checkout. Safe to repeat. */
export async function startCodVerification(
  merchantId: string,
  shopifyOrderId: string | bigint,
  adminClient?: AdminGraphql,
): Promise<Outcome> {
  const m = await loadMerchant(merchantId);
  if (!m?.settings?.codVerifyEnabled)
    return { status: "skipped", reason: "COD confirmation is off" };
  const db = forMerchant(merchantId);
  const orderId = BigInt(shopifyOrderId);
  if (
    await db.codVerification.findFirst({
      where: { shopifyOrderId: orderId },
      select: { id: true },
    })
  ) {
    return { status: "skipped", reason: "Already started" };
  }

  const admin = adminClient ?? (await adminFor(merchantId));
  const orderGid = toGid("Order", orderId);
  const o = (await adminQuery(admin, ORDER_FOR_COD, { id: orderGid })).order;
  if (!o) return { status: "skipped", reason: "Order not found" };
  if (o.cancelledAt) return { status: "skipped", reason: "Order is cancelled" };
  if (!isCodGateway(o.paymentGatewayNames))
    return { status: "skipped", reason: "Not a Cash on Delivery order" };
  if (String(o.displayFinancialStatus) === "PAID")
    return { status: "skipped", reason: "Order is paid" };
  if (
    (o.customAttributes ?? []).some(
      (a: { key: string }) => a.key === ATTR_CHECKOUT,
    )
  ) {
    return {
      status: "skipped",
      reason: "Placed through our assistant, already confirmed by code",
    };
  }

  const hours = Math.min(Math.max(m.settings.codVerifyHours, 1), 72);
  const base = {
    merchantId,
    shopifyOrderId: orderId,
    orderName: String(o.name),
    total: new Prisma.Decimal(o.totalPriceSet.shopMoney.amount),
    currency: String(o.totalPriceSet.shopMoney.currencyCode),
  };
  const mobile =
    indianMobile(o.phone) ??
    indianMobile(o.shippingAddress?.phone) ??
    indianMobile(o.billingAddress?.phone);
  const mode = deliveryMode(m);

  try {
    if (!mobile || !mode) {
      const row = await db.codVerification.create({
        data: {
          ...base,
          status: mobile ? "FAILED" : "NO_PHONE",
          error: mobile
            ? "No SMS provider can send links for this store"
            : "The order has no Indian mobile number",
          expiresAt: new Date(),
        },
      });
      if (!mobile) await retag(admin, orderGid, [COD_TAGS.noPhone]);
      await audit(merchantId, "cod_verification.not_sent", row.id, {
        order: base.orderName,
        reason: row.error,
      });
      return {
        status: "skipped",
        reason: row.error ?? undefined,
        verificationId: row.id,
      };
    }

    const token = randomBytes(24).toString("base64url");
    const link = `${appUrl()}/cod/${token}`;
    const row = await db.codVerification.create({
      data: {
        ...base,
        status: "PENDING",
        tokenHash: tokenHash(token),
        phoneMasked: `+91 ******${mobile.slice(-4)}`,
        phoneHash: await hashIdentifier(`91${mobile}`),
        expiresAt: new Date(Date.now() + hours * 3600 * 1000),
      },
    });

    if (mode === "test") {
      await db.codVerification.update({
        where: { id: row.id },
        data: { linkTestEnc: await encrypt(link, linkAad(row.id)) },
      });
    } else {
      const text = codSmsText({
        storeName: m.name,
        orderName: base.orderName,
        totalText: formatMoney(base.total, base.currency),
        link,
        hours,
      });
      try {
        await smsSender()!.sendText!(`91${mobile}`, text);
      } catch (err) {
        log.error("COD confirmation SMS failed", err);
        await db.codVerification.update({
          where: { id: row.id },
          data: {
            status: "FAILED",
            error: "The SMS could not be sent",
            tokenHash: null,
          },
        });
        return {
          status: "skipped",
          reason: "SMS failed",
          verificationId: row.id,
        };
      }
    }
    await retag(admin, orderGid, [COD_TAGS.pending]);
    await audit(merchantId, "cod_verification.sent", row.id, {
      order: base.orderName,
      mode,
    });
    return { status: "started", verificationId: row.id };
  } catch (err) {
    // Two deliveries of the same webhook at once: the unique (merchant, order) index lets only one through.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    )
      return { status: "skipped", reason: "Already started" };
    throw err;
  }
}

/** Every 15 minutes: close links nobody used, and start confirmations for COD orders whose webhook we missed. */
export async function maintainCodVerifications() {
  const now = new Date();
  const due = await systemDb.codVerification.findMany({
    where: { status: "PENDING", expiresAt: { lt: now } },
    take: 100,
  });
  let expired = 0;
  for (const v of due) {
    const lock = await systemDb.codVerification.updateMany({
      where: { id: v.id, status: "PENDING" },
      data: {
        status: "EXPIRED",
        tokenHash: null,
        linkTestEnc: null,
        decidedAt: now,
      },
    });
    if (!lock.count) continue;
    expired++;
    const m = await loadMerchant(v.merchantId);
    if (!m || m.status === "UNINSTALLED" || m.status === "DELETED") continue;
    const admin = await adminFor(v.merchantId);
    const gid = toGid("Order", v.shopifyOrderId);
    await retag(admin, gid, [COD_TAGS.expired], [COD_TAGS.pending]);
    if (m.settings?.codVerifyAutoCancel)
      await cancelOrder(
        admin,
        gid,
        "OTHER",
        "Cash on Delivery order not confirmed by the buyer in time (Miracle AI Commerce).",
      );
  }

  let started = 0;
  const merchants = await systemDb.merchant.findMany({
    where: { status: "ACTIVE", settings: { codVerifyEnabled: true } },
    select: { id: true },
  });
  const since = new Date(Date.now() - SWEEP_HOURS * 3600 * 1000).toISOString();
  for (const { id } of merchants) {
    try {
      const admin = await adminFor(id);
      const data = await adminQuery(admin, RECENT_ORDERS, {
        query: `created_at:>='${since}'`,
      });
      const candidates = (data.orders?.nodes ?? []).filter(
        (n: any) => !n.cancelledAt && isCodGateway(n.paymentGatewayNames),
      );
      if (!candidates.length) continue;
      const known = await forMerchant(id).codVerification.findMany({
        where: {
          shopifyOrderId: {
            in: candidates.map((n: any) => BigInt(n.legacyResourceId)),
          },
        },
        select: { shopifyOrderId: true },
      });
      const seen = new Set(known.map((k) => k.shopifyOrderId.toString()));
      for (const n of candidates) {
        if (seen.has(String(n.legacyResourceId))) continue;
        const r = await startCodVerification(id, n.legacyResourceId, admin);
        if (r.status === "started") started++;
      }
    } catch (err) {
      log.warn("COD sweep failed for a store", { error: String(err) });
    }
  }
  return { codExpired: expired, codStarted: started };
}

async function findByToken(token: string) {
  if (!isTokenShape(token)) return null;
  return systemDb.codVerification.findUnique({
    where: { tokenHash: tokenHash(token) },
  });
}

/** The buyer's page (GET): order summary and the two buttons. Changes nothing. */
export async function codPageData(
  token: string,
  actionUrl: string,
): Promise<CodPageInput | null> {
  const v = await findByToken(token);
  if (!v) return null;
  const m = await loadMerchant(v.merchantId);
  if (!m) return null;
  let items: CodPageInput["items"] = [];
  try {
    const data = await adminQuery(await adminFor(v.merchantId), ORDER_ITEMS, {
      id: toGid("Order", v.shopifyOrderId),
    });
    items = (data.order?.lineItems?.nodes ?? []).map((n: any) => ({
      title: n.variantTitle
        ? `${n.title} (${n.variantTitle})`
        : String(n.title),
      quantity: Number(n.quantity),
    }));
  } catch (err) {
    log.warn("COD page: order items not loaded", { error: String(err) });
  }
  const status =
    v.status === "PENDING" && v.expiresAt < new Date() ? "EXPIRED" : v.status;
  return {
    storeName: m.name,
    orderName: v.orderName,
    totalText: formatMoney(v.total, v.currency),
    items,
    phoneMasked: v.phoneMasked,
    status,
    actionUrl,
  };
}

/** The buyer pressed a button (POST). Only a PENDING link can be decided, once. */
export async function decideCodVerification(
  token: string,
  decision: "confirm" | "decline",
  actionUrl: string,
): Promise<CodPageInput | null> {
  const v = await findByToken(token);
  if (!v) return null;
  if (v.status === "PENDING" && v.expiresAt >= new Date()) {
    const status = decision === "confirm" ? "CONFIRMED" : "DECLINED";
    // tokenHash stays, so the buyer can open the link again and see the result.
    const lock = await systemDb.codVerification.updateMany({
      where: { id: v.id, status: "PENDING" },
      data: { status, decidedAt: new Date(), linkTestEnc: null },
    });
    if (lock.count) {
      const m = await loadMerchant(v.merchantId);
      const admin = await adminFor(v.merchantId);
      const gid = toGid("Order", v.shopifyOrderId);
      if (status === "CONFIRMED") {
        await retag(admin, gid, [COD_TAGS.confirmed], [COD_TAGS.pending]);
      } else {
        await retag(admin, gid, [COD_TAGS.declined], [COD_TAGS.pending]);
        if (m?.settings?.codVerifyAutoCancel)
          await cancelOrder(
            admin,
            gid,
            "CUSTOMER",
            "The buyer cancelled this Cash on Delivery order from the confirmation link (Miracle AI Commerce).",
          );
      }
      await audit(
        v.merchantId,
        `cod_verification.${status.toLowerCase()}`,
        v.id,
        { order: v.orderName },
      );
    }
  }
  return codPageData(token, actionUrl);
}

/** App admin (behind the Shopify admin login): recent confirmations; the test link only on a development store. */
export async function recentCodVerifications(
  merchantId: string,
  showTestLinks: boolean,
) {
  const rows = await forMerchant(merchantId).codVerification.findMany({
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      shopifyOrderId: r.shopifyOrderId.toString(),
      orderName: r.orderName,
      status: r.status,
      total: formatMoney(r.total, r.currency),
      phone: r.phoneMasked ?? "",
      error: r.error ?? "",
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      testLink:
        showTestLinks && r.status === "PENDING" && r.linkTestEnc
          ? await decrypt(r.linkTestEnc, linkAad(r.id))
          : null,
    })),
  );
}

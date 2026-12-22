import type { BillingStatus, SubscriptionPlan } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { env } from "../../env.server";
import { adminQuery, assertNoUserErrors, type AdminGraphql } from "../shopify/admin.server";

// App billing through the Shopify Billing API (recurring app subscriptions). Plans live in subscription_plans
// (npm run plans:seed); prices are a business decision and are not in code. Shopify charges the merchant;
// we only keep the subscription id and status (billing_records). BILLING_REQUIRED=true hides AI surfaces
// for merchants without an active plan (merchants/access.server.ts).

const CREATE_SUBSCRIPTION = `#graphql
  mutation CreateSubscription($name: String!, $returnUrl: URL!, $test: Boolean, $trialDays: Int, $lineItems: [AppSubscriptionLineItemInput!]!) {
    appSubscriptionCreate(name: $name, returnUrl: $returnUrl, test: $test, trialDays: $trialDays, lineItems: $lineItems, replacementBehavior: APPLY_IMMEDIATELY) {
      appSubscription { id status }
      confirmationUrl
      userErrors { field message }
    }
  }`;

const ACTIVE_SUBSCRIPTIONS = `#graphql
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        test
        createdAt
        currentPeriodEnd
        lineItems {
          plan {
            pricingDetails {
              __typename
              ... on AppRecurringPricing { interval price { amount currencyCode } }
            }
          }
        }
      }
    }
  }`;

const CANCEL_SUBSCRIPTION = `#graphql
  mutation CancelSubscription($id: ID!) {
    appSubscriptionCancel(id: $id, prorate: false) {
      appSubscription { id status }
      userErrors { field message }
    }
  }`;

const STATUS: Record<string, BillingStatus> = {
  PENDING: "PENDING",
  ACCEPTED: "PENDING",
  ACTIVE: "ACTIVE",
  CANCELLED: "CANCELLED",
  DECLINED: "DECLINED",
  EXPIRED: "EXPIRED",
  FROZEN: "FROZEN",
};

export const billingStatusOf = (s: unknown): BillingStatus => STATUS[String(s ?? "").toUpperCase()] ?? "PENDING";

export async function listPlans(): Promise<SubscriptionPlan[]> {
  return systemDb.subscriptionPlan.findMany({ where: { active: true }, orderBy: { priceAmount: "asc" } });
}

export async function hasActivePlan(merchantId: string): Promise<boolean> {
  return (await systemDb.billingRecord.count({ where: { merchantId, status: "ACTIVE" } })) > 0;
}

export async function currentBilling(merchantId: string) {
  return forMerchant(merchantId).billingRecord.findFirst({
    where: { status: { in: ["ACTIVE", "PENDING", "FROZEN"] } },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    include: { plan: true },
  });
}

/** Creates the subscription at Shopify; the merchant approves it on the returned confirmation page. */
export async function startSubscription(merchantId: string, admin: AdminGraphql, planKey: string, returnUrl: string) {
  const plan = await systemDb.subscriptionPlan.findFirst({ where: { key: planKey, active: true } });
  if (!plan) throw new Error("That plan does not exist");
  const merchant = await systemDb.merchant.findUniqueOrThrow({ where: { id: merchantId }, select: { isDevStore: true } });
  const test = env().BILLING_TEST || merchant.isDevStore;
  const data = await adminQuery(admin, CREATE_SUBSCRIPTION, {
    name: plan.name,
    returnUrl,
    test,
    trialDays: plan.trialDays || null,
    lineItems: [
      {
        plan: {
          appRecurringPricingDetails: {
            price: { amount: plan.priceAmount.toString(), currencyCode: plan.currency },
            interval: plan.interval === "ANNUAL" ? "ANNUAL" : "EVERY_30_DAYS",
          },
        },
      },
    ],
  });
  const payload = data.appSubscriptionCreate;
  assertNoUserErrors("appSubscriptionCreate", payload?.userErrors);
  const sub = payload.appSubscription;
  await forMerchant(merchantId).billingRecord.upsert({
    where: { shopifySubscriptionId: sub.id },
    create: { merchantId, planId: plan.id, shopifySubscriptionId: sub.id, status: billingStatusOf(sub.status), amount: plan.priceAmount, currency: plan.currency, test },
    update: { status: billingStatusOf(sub.status) },
  });
  await forMerchant(merchantId).auditLog.create({
    data: { merchantId, actorType: "MERCHANT_USER", action: "billing.subscribe", targetType: "plan", targetId: plan.key, metadata: { test } },
  });
  return { confirmationUrl: payload.confirmationUrl as string };
}

/** Reads the active subscriptions from Shopify and updates billing_records (after the merchant returns, and nightly). */
export async function syncSubscriptions(merchantId: string, admin: AdminGraphql) {
  const data = await adminQuery(admin, ACTIVE_SUBSCRIPTIONS);
  const subs: any[] = data?.currentAppInstallation?.activeSubscriptions ?? [];
  const db = forMerchant(merchantId);
  const plans = await systemDb.subscriptionPlan.findMany();
  for (const s of subs) {
    const pricing = s.lineItems?.[0]?.plan?.pricingDetails;
    const amount = pricing?.price?.amount ?? "0";
    const currency = pricing?.price?.currencyCode ?? "USD";
    const plan = plans.find((p) => p.name === s.name);
    const fields = {
      status: billingStatusOf(s.status),
      test: Boolean(s.test),
      periodEnd: s.currentPeriodEnd ? new Date(s.currentPeriodEnd) : null,
      planId: plan?.id ?? null,
    };
    await db.billingRecord.upsert({
      where: { shopifySubscriptionId: s.id },
      create: { merchantId, shopifySubscriptionId: s.id, amount: new Prisma.Decimal(amount), currency, periodStart: s.createdAt ? new Date(s.createdAt) : null, ...fields },
      update: fields,
    });
  }
  // Records we think are active but Shopify no longer lists.
  const activeIds = subs.map((s) => s.id);
  await db.billingRecord.updateMany({
    where: { status: "ACTIVE", shopifySubscriptionId: { notIn: activeIds.length ? activeIds : ["-"] } },
    data: { status: "CANCELLED" },
  });
  return { active: subs.length };
}

/** app_subscriptions/update webhook. */
export async function onSubscriptionUpdate(merchantId: string, payload: any) {
  const s = payload?.app_subscription;
  const id: string | undefined = s?.admin_graphql_api_id;
  if (!id) return { skipped: "No subscription id" };
  const db = forMerchant(merchantId);
  const plan = s.name ? await systemDb.subscriptionPlan.findFirst({ where: { name: s.name } }) : null;
  const status = billingStatusOf(s.status);
  await db.billingRecord.upsert({
    where: { shopifySubscriptionId: id },
    create: {
      merchantId,
      shopifySubscriptionId: id,
      planId: plan?.id ?? null,
      status,
      amount: new Prisma.Decimal(s.price ?? plan?.priceAmount ?? 0),
      currency: s.currency ?? plan?.currency ?? "USD",
      periodStart: s.created_at ? new Date(s.created_at) : null,
    },
    update: { status, ...(plan ? { planId: plan.id } : {}) },
  });
  await db.auditLog.create({ data: { merchantId, actorType: "SHOPIFY", action: "billing.update", targetType: "subscription", targetId: id, metadata: { status } } });
  return { status };
}

export async function cancelSubscription(merchantId: string, admin: AdminGraphql, subscriptionId: string) {
  const record = await forMerchant(merchantId).billingRecord.findFirst({ where: { shopifySubscriptionId: subscriptionId } });
  if (!record) throw new Error("Subscription not found");
  const data = await adminQuery(admin, CANCEL_SUBSCRIPTION, { id: subscriptionId });
  assertNoUserErrors("appSubscriptionCancel", data.appSubscriptionCancel?.userErrors);
  await forMerchant(merchantId).billingRecord.update({ where: { id: record.id }, data: { status: "CANCELLED", periodEnd: new Date() } });
  await forMerchant(merchantId).auditLog.create({ data: { merchantId, actorType: "MERCHANT_USER", action: "billing.cancel", targetType: "subscription", targetId: subscriptionId } });
}

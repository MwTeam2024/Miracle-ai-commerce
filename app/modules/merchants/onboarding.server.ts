import { forMerchant, systemDb } from "../../db.server";
import { ensurePlatformRows } from "../connectors/checks.server";
import { adminQuery, assertNoUserErrors, type AdminGraphql } from "../shopify/admin.server";
import { gidToId } from "../shopify/gid";
import { saveStorefrontToken, storefrontCredentialId } from "../shopify/session-storage.server";

// Runs from afterAuth (install and every new token). Each step is safe to repeat.

const SHOP_QUERY = `#graphql
  query OnboardingShop {
    shop {
      id
      name
      email
      currencyCode
      ianaTimezone
      primaryDomain { host }
      billingAddress { countryCodeV2 }
      plan { publicDisplayName partnerDevelopment }
    }
  }`;

const CREATE_STOREFRONT_TOKEN = `#graphql
  mutation CreateStorefrontToken($input: StorefrontAccessTokenInput!) {
    storefrontAccessTokenCreate(input: $input) {
      storefrontAccessToken { accessToken accessScopes { handle } }
      userErrors { field message }
    }
  }`;

export async function onboardMerchant(shop: string, admin: AdminGraphql) {
  // 1. Shop details → merchant row
  const { shop: info } = await adminQuery(admin, SHOP_QUERY);
  const merchant = await systemDb.merchant.update({
    where: { shopDomain: shop },
    data: {
      shopifyShopId: gidToId(info.id),
      name: info.name,
      email: info.email ?? null,
      currency: info.currencyCode,
      country: info.billingAddress?.countryCodeV2 ?? null,
      timezone: info.ianaTimezone ?? null,
      primaryDomain: info.primaryDomain?.host ?? null,
      shopifyPlan: info.plan?.publicDisplayName ?? null,
      isDevStore: Boolean(info.plan?.partnerDevelopment),
      // Re-install: the store is no longer waiting for deletion.
      uninstalledAt: null,
      dataDeleteAfter: null,
    },
  });
  const wasActive = merchant.status === "ACTIVE";
  const db = forMerchant(merchant.id);
  const step = (onboardingStep: string) =>
    systemDb.merchant.update({ where: { id: merchant.id }, data: { onboardingStep } });

  // 2. Settings with defaults
  await db.merchantSetting.upsert({ where: { merchantId: merchant.id }, create: { merchantId: merchant.id }, update: {} });
  await step("settings");

  // 3. Storefront API token (for carts and live price checks later). Failure does not stop the install.
  const hasToken = await systemDb.shopifyCredential.findUnique({ where: { id: storefrontCredentialId(shop) }, select: { id: true } });
  if (!hasToken) {
    try {
      const data = await adminQuery(admin, CREATE_STOREFRONT_TOKEN, { input: { title: "Miracle AI commerce" } });
      const payload = data.storefrontAccessTokenCreate;
      assertNoUserErrors("storefrontAccessTokenCreate", payload?.userErrors);
      const token = payload.storefrontAccessToken;
      await saveStorefrontToken(
        systemDb,
        merchant.id,
        shop,
        token.accessToken,
        (token.accessScopes ?? []).map((s: { handle: string }) => s.handle).join(","),
      );
      await step("storefront_token");
    } catch (err: any) {
      await db.auditLog.create({
        data: { merchantId: merchant.id, actorType: "SYSTEM", action: "onboarding.storefront_token_failed", metadata: { error: String(err?.message ?? err).slice(0, 500) } },
      });
    }
  }

  // 4. Platform rows (global) and this merchant's connection rows
  for (const platform of await ensurePlatformRows()) {
    await db.merchantPlatformConnection.upsert({
      where: { merchantId_platformId: { merchantId: merchant.id, platformId: platform.id } },
      create: { merchantId: merchant.id, platformId: platform.id },
      update: {},
    });
  }
  await step("platforms");

  // 5. First full product sync (only if none has run or is running)
  const { enqueue } = await import("../jobs/queue.server");
  const syncs = await db.syncRun.count({ where: { kind: "FULL", status: { in: ["RUNNING", "PROCESSING", "SUCCEEDED"] } } });
  if (syncs === 0) {
    await enqueue("full-sync", { merchantId: merchant.id }, { jobId: `full-sync-${merchant.id}-${Date.now()}` });
    await step("sync_queued");
  }

  // 6. Store policies, billing state and platform checks (background; checks wait for the first sync)
  const hour = new Date().toISOString().slice(0, 13).replace(/[^0-9]/g, "");
  await enqueue("policies-sync", { merchantId: merchant.id }, { jobId: `policies-${merchant.id}-install-${hour}` });
  await enqueue("billing-sync", { merchantId: merchant.id }, { jobId: `billing-${merchant.id}-install-${hour}` });
  await enqueue("connector-checks", { merchantId: merchant.id }, { jobId: `connectors-${merchant.id}-install-${hour}`, delayMs: 3 * 60 * 1000 });

  // 7. Active
  await systemDb.merchant.update({ where: { id: merchant.id }, data: { status: "ACTIVE" } });
  if (!wasActive) {
    await db.auditLog.create({
      data: { merchantId: merchant.id, actorType: "SHOPIFY", action: "merchant.install", targetType: "shop", targetId: shop },
    });
  }
  return merchant.id;
}

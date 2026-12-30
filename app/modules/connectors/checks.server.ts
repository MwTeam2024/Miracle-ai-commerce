import type { Prisma, SubmissionStatus } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { refreshShopInfo } from "../agentic/visibility.server";
import { adminFor, loadMerchant } from "../merchants/access.server";
import { log } from "../observability/log.server";
import { discoverUcp } from "../protocols/ucp/client.server";
import type { AdminGraphql } from "../shopify/admin.server";
import { connectorFor, type CheckInput } from "./connectors.server";
import { FACTS_CHECKED_AT, PLATFORMS } from "./platforms";
import { checkReadiness, type ReadinessReport } from "./readiness.server";
import { appEmbedStatus, type EmbedStatus } from "./theme.server";

// Runs every connector's checkIntegrationStatus for one merchant and saves the result per platform
// (merchant_platform_connections). Called after install, nightly, and from the dashboard ("Check again").

/** Global platform rows (same for every merchant). */
export async function ensurePlatformRows() {
  for (const p of PLATFORMS) {
    await systemDb.aiPlatform.upsert({
      where: { key: p.key },
      create: { key: p.key, name: p.name, kind: p.kind, capabilities: p.capabilities, notes: p.notes, factsCheckedAt: FACTS_CHECKED_AT },
      update: { name: p.name, kind: p.kind, capabilities: p.capabilities, notes: p.notes, factsCheckedAt: FACTS_CHECKED_AT },
    });
  }
  return systemDb.aiPlatform.findMany({ where: { key: { in: PLATFORMS.map((p) => p.key) } } });
}

/** Our own directory listings (merchantId empty): latest status per platform key. */
export async function ourListings(): Promise<Record<string, SubmissionStatus | undefined>> {
  const rows = await systemDb.platformSubmission.findMany({
    where: { merchantId: null },
    orderBy: { updatedAt: "desc" },
    select: { status: true, platform: { select: { key: true } } },
  });
  const out: Record<string, SubmissionStatus | undefined> = {};
  for (const r of rows) out[r.platform.key] ??= r.status;
  return out;
}

export async function runConnectorChecks(merchantId: string, opts: { admin?: AdminGraphql | null } = {}) {
  const merchant = await loadMerchant(merchantId);
  if (!merchant || merchant.status !== "ACTIVE" || !merchant.settings) return { skipped: "Merchant is not active" };
  const db = forMerchant(merchantId);

  const admin = opts.admin ?? (await adminFor(merchantId).catch(() => null));
  let readiness: ReadinessReport | null = null;
  try {
    readiness = await checkReadiness(merchant);
    await db.merchantSetting.update({
      where: { merchantId },
      data: { readiness: readiness as unknown as Prisma.InputJsonValue, readinessCheckedAt: new Date() },
    });
  } catch (err) {
    log.warn("readiness check failed", { merchantId, error: String(err) });
  }
  // Plan and the countries the store ships to, for the AI visibility page (AI channels need certain countries).
  if (admin) await refreshShopInfo(merchantId, admin);
  const appEmbed: EmbedStatus = admin ? await appEmbedStatus(admin) : { enabled: null, theme: null, error: "No Admin API access" };
  const ucp = await discoverUcp(merchant.shopDomain).catch(() => null);
  const listings = await ourListings();
  const productsShown =
    readiness?.catalogue.shown ??
    (await db.product.count({ where: { deletedAt: null, status: "ACTIVE", excluded: false, publishedOnline: true, available: true } }));

  const platforms = await ensurePlatformRows();
  const connections = await db.merchantPlatformConnection.findMany({ select: { platformId: true, enabledByMerchant: true } });
  const summary: Record<string, string> = {};

  for (const platform of platforms) {
    const connector = connectorFor(platform.key);
    if (!connector) continue;
    const enabledByMerchant = connections.find((c) => c.platformId === platform.id)?.enabledByMerchant ?? true;
    const input: CheckInput = {
      merchant: { id: merchant.id, name: merchant.name, shopDomain: merchant.shopDomain, primaryDomain: merchant.primaryDomain, country: merchant.country },
      settings: merchant.settings,
      enabledByMerchant,
      productsShown,
      readiness,
      ucp,
      appEmbed,
      listings,
      apiKey: process.env.SHOPIFY_API_KEY,
    };
    try {
      const r = await connector.checkIntegrationStatus(input);
      const data = {
        status: r.status,
        statusReason: r.reason.slice(0, 500),
        merchantSteps: r.steps as unknown as Prisma.InputJsonValue,
        capabilities: r.capabilities as unknown as Prisma.InputJsonValue,
        lastCheckedAt: new Date(),
      };
      await db.merchantPlatformConnection.upsert({
        where: { merchantId_platformId: { merchantId, platformId: platform.id } },
        create: { merchantId, platformId: platform.id, ...data },
        update: data,
      });
      summary[platform.key] = r.status;
    } catch (err) {
      log.error("connector check failed", err, { merchantId, platform: platform.key });
      await db.merchantPlatformConnection.upsert({
        where: { merchantId_platformId: { merchantId, platformId: platform.id } },
        create: { merchantId, platformId: platform.id, status: "ERROR", statusReason: "Check failed; we will try again.", lastCheckedAt: new Date() },
        update: { status: "ERROR", statusReason: "Check failed; we will try again.", lastCheckedAt: new Date() },
      });
      summary[platform.key] = "ERROR";
    }
  }

  await db.auditLog.create({ data: { merchantId, actorType: "SYSTEM", action: "connectors.check", metadata: summary } });
  return { checked: Object.keys(summary).length, summary };
}

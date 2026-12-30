// Tenant scope for Prisma queries. Pure functions, so they can be tested without a database.
// db.forMerchant(id) (app/db.server.ts) runs every model query through scopeArgs().
//
// Limits (by design, keep code inside them):
//  - Nested writes (`create: { items: { create: [...] } }`) are not scoped: write child rows with their own call.
//  - Use scalar merchantId, never `merchant: { connect }`, in scoped writes.
//  - Raw SQL is not scoped: add `merchant_id = $1` yourself.

/** Models whose rows belong to one merchant (column merchant_id). Checked against schema.prisma by a test. */
export const TENANT_MODELS = new Set([
  "ShopifyCredential",
  "MerchantSetting",
  "Product",
  "ProductVariant",
  "InventorySnapshot",
  "SyncRun",
  "MerchantPlatformConnection",
  "PlatformSubmission",
  "Conversation",
  "CommerceSession",
  "Cart",
  "CartItem",
  "Checkout",
  "CodVerification",
  "Order",
  "PaymentTransaction",
  "AgentAction",
  "WebhookEvent",
  "AuditLog",
  "BillingRecord",
  "StoreCustomerAccount",
  "CustomerSession",
  "CustomerLoginRequest",
  "StoreConnection",
  "OAuthCode",
  "OAuthToken",
]);

/** Shared reference data: no merchant column, same for everyone. */
export const GLOBAL_MODELS = new Set(["AiPlatform", "SubscriptionPlan"]);

/**
 * Platform tables that belong to no merchant: buyers (one buyer can have accounts at several stores) and AI apps.
 * A merchant-scoped client refuses them; the customer and OAuth modules use systemDb and check the store themselves.
 */
export const PLATFORM_MODELS = new Set(["Customer", "OAuthClient"]);

const WHERE_OPS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
]);
const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);
const MERCHANT_READ_OPS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count", "update"]);

export class TenantScopeError extends Error {}

type Args = Record<string, any> | undefined;

function scopedWhere(where: any, key: string, merchantId: string) {
  if (where && key in where && where[key] !== merchantId) {
    throw new TenantScopeError(`Query asks for another merchant's rows (${key})`);
  }
  return { ...(where ?? {}), [key]: merchantId };
}

function scopedData(data: any, merchantId: string, model: string) {
  if (!data || typeof data !== "object") return data;
  if ("merchant" in data) {
    throw new TenantScopeError(`${model}: use merchantId, not a merchant relation, in scoped writes`);
  }
  if ("merchantId" in data && data.merchantId !== merchantId) {
    throw new TenantScopeError(`${model}: cannot write a row for another merchant`);
  }
  return { ...data, merchantId };
}

function checkUpdateData(data: any, model: string, merchantId: string) {
  if (data && typeof data === "object") {
    if ("merchant" in data) throw new TenantScopeError(`${model}: cannot move a row to another merchant`);
    if ("merchantId" in data && data.merchantId !== merchantId) {
      throw new TenantScopeError(`${model}: cannot move a row to another merchant`);
    }
  }
}

export function scopeArgs(model: string, operation: string, args: Args, merchantId: string): Args {
  if (!merchantId) throw new TenantScopeError("forMerchant() needs a merchant id");
  const a: Record<string, any> = { ...(args ?? {}) };

  if (GLOBAL_MODELS.has(model)) return args;

  if (model === "Merchant") {
    if (!MERCHANT_READ_OPS.has(operation)) {
      throw new TenantScopeError(`Merchant.${operation} is not allowed on a merchant-scoped client`);
    }
    a.where = scopedWhere(a.where, "id", merchantId);
    return a;
  }

  if (PLATFORM_MODELS.has(model)) {
    throw new TenantScopeError(`${model} belongs to no merchant: use systemDb in the customer or OAuth module`);
  }
  if (!TENANT_MODELS.has(model)) {
    throw new TenantScopeError(`${model} has no merchant column: read it through its parent instead`);
  }

  if (WHERE_OPS.has(operation)) {
    a.where = scopedWhere(a.where, "merchantId", merchantId);
    if (operation.startsWith("update")) checkUpdateData(a.data, model, merchantId);
    return a;
  }
  if (CREATE_OPS.has(operation)) {
    a.data = Array.isArray(a.data)
      ? a.data.map((d: any) => scopedData(d, merchantId, model))
      : scopedData(a.data, merchantId, model);
    return a;
  }
  if (operation === "upsert") {
    a.where = scopedWhere(a.where, "merchantId", merchantId);
    a.create = scopedData(a.create, merchantId, model);
    checkUpdateData(a.update, model, merchantId);
    return a;
  }
  throw new TenantScopeError(`${model}.${operation} is not supported on a merchant-scoped client`);
}

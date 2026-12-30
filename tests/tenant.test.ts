import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GLOBAL_MODELS, PLATFORM_MODELS, TENANT_MODELS, TenantScopeError, scopeArgs } from "../app/modules/merchants/tenant";

// Tenant isolation: forMerchant(id) runs every query through scopeArgs().

const A = "merchant_a";
const B = "merchant_b";

describe("scopeArgs", () => {
  it("adds the merchant to reads, counts and deletes", () => {
    expect(scopeArgs("Product", "findMany", { where: { title: "x" } }, A)).toEqual({ where: { title: "x", merchantId: A } });
    expect(scopeArgs("Product", "count", undefined, A)).toEqual({ where: { merchantId: A } });
    expect(scopeArgs("Cart", "deleteMany", { where: { status: "ABANDONED" } }, A)).toEqual({ where: { status: "ABANDONED", merchantId: A } });
  });

  it("refuses to read or delete another merchant's rows", () => {
    expect(() => scopeArgs("Order", "findFirst", { where: { merchantId: B } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Order", "deleteMany", { where: { merchantId: B } }, A)).toThrow(TenantScopeError);
  });

  it("sets the merchant on creates", () => {
    expect(scopeArgs("Cart", "create", { data: { id: "c1" } }, A)).toEqual({ data: { id: "c1", merchantId: A } });
    expect(scopeArgs("CartItem", "createMany", { data: [{ id: "1" }, { id: "2" }] }, A)).toEqual({
      data: [
        { id: "1", merchantId: A },
        { id: "2", merchantId: A },
      ],
    });
  });

  it("refuses writes for another merchant or through the merchant relation", () => {
    expect(() => scopeArgs("Cart", "create", { data: { merchantId: B } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Cart", "create", { data: { merchant: { connect: { id: A } } } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Cart", "update", { where: { id: "c1" }, data: { merchantId: B } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Cart", "updateMany", { where: {}, data: { merchant: { connect: { id: B } } } }, A)).toThrow(TenantScopeError);
  });

  it("scopes both sides of an upsert", () => {
    expect(
      scopeArgs("BillingRecord", "upsert", { where: { shopifySubscriptionId: "s1" }, create: { status: "ACTIVE" }, update: { status: "ACTIVE" } }, A),
    ).toEqual({
      where: { shopifySubscriptionId: "s1", merchantId: A },
      create: { status: "ACTIVE", merchantId: A },
      update: { status: "ACTIVE" },
    });
    expect(() => scopeArgs("BillingRecord", "upsert", { where: { id: "1" }, create: {}, update: { merchantId: B } }, A)).toThrow(TenantScopeError);
  });

  it("limits the Merchant table to the merchant's own row, read or update only", () => {
    expect(scopeArgs("Merchant", "findUnique", { where: { id: A } }, A)).toEqual({ where: { id: A } });
    expect(scopeArgs("Merchant", "update", { where: {}, data: { name: "x" } }, A)).toEqual({ where: { id: A }, data: { name: "x" } });
    expect(() => scopeArgs("Merchant", "findMany", { where: { id: B } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Merchant", "delete", { where: { id: A } }, A)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Merchant", "create", { data: {} }, A)).toThrow(TenantScopeError);
  });

  it("passes shared tables through and refuses tables without a merchant column", () => {
    const args = { where: { key: "chatgpt" } };
    expect(scopeArgs("AiPlatform", "findUnique", args, A)).toBe(args);
    expect(() => scopeArgs("Message", "findMany", {}, A)).toThrow(/through its parent/);
    expect(() => scopeArgs("Product", "findMany", {}, "")).toThrow(TenantScopeError);
    expect(() => scopeArgs("Product", "aggregateRaw", {}, A)).toThrow(/not supported/);
  });
});

describe("TENANT_MODELS matches prisma/schema.prisma", () => {
  const schema = readFileSync(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
  const models = new Map<string, string>();
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) models.set(m[1], m[2]);
  const hasMerchantColumn = (body: string | undefined) => /^\s+merchantId\s/m.test(body ?? "");

  it("lists exactly the models with a merchantId column", () => {
    const withMerchant = [...models].filter(([, body]) => hasMerchantColumn(body)).map(([name]) => name);
    expect(withMerchant.sort()).toEqual([...TENANT_MODELS].sort());
  });

  it("knows every model", () => {
    // Message rows are read through their conversation (which carries the merchant).
    const known = new Set([...TENANT_MODELS, ...GLOBAL_MODELS, ...PLATFORM_MODELS, "Merchant", "Message"]);
    expect([...models.keys()].filter((m) => !known.has(m))).toEqual([]);
  });

  it("shared models have no merchant column", () => {
    for (const g of GLOBAL_MODELS) expect(hasMerchantColumn(models.get(g))).toBe(false);
    for (const g of PLATFORM_MODELS) expect(hasMerchantColumn(models.get(g))).toBe(false);
  });

  it("refuses platform tables (buyers, AI apps) on a merchant-scoped client", () => {
    expect(() => scopeArgs("Customer", "findMany", {}, A)).toThrow(/belongs to no merchant/);
    expect(() => scopeArgs("OAuthClient", "findUnique", { where: { clientId: "x" } }, A)).toThrow(/belongs to no merchant/);
    expect(scopeArgs("OAuthToken", "findMany", { where: { kind: "ACCESS" } }, A)).toEqual({ where: { kind: "ACCESS", merchantId: A } });
  });
});

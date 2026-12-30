import { beforeEach, describe, expect, it, vi } from "vitest";

// Buyer login in the MCP server and the tools: which tools ask for a login, the challenge the AI app gets,
// tokens of another store, missing scopes, and who owns a cart. No database: systemDb is a small fake.

const db = vi.hoisted(() => {
  const merchants = new Map<string, any>();
  const variants = new Map<string, any>();
  const carts = new Map<string, any>();
  const checkouts = new Map<string, any>();
  return {
    merchants,
    variants,
    carts,
    checkouts,
    agentActionCreate: vi.fn(async (_a: unknown) => ({})),
    cartUpdate: vi.fn(async (a: any) => {
      const c = carts.get(a.where.id);
      Object.assign(c, a.data);
      return c;
    }),
  };
});

vi.mock("../app/db.server", () => ({
  systemDb: {
    agentAction: { create: (a: unknown) => db.agentActionCreate(a) },
    merchant: {
      findUnique: async (a: any) => db.merchants.get(a.where.id) ?? null,
      findMany: async () => [...db.merchants.values()].map((m) => ({ id: m.id })),
    },
    merchantSetting: {
      findUnique: async (a: any) => db.merchants.get(a.where.merchantId)?.settings ?? null,
      findMany: async () => [],
    },
    billingRecord: { count: async () => 1 },
    productVariant: {
      findMany: async (a: any) => (a.where.id.in as string[]).map((id) => db.variants.get(id)).filter(Boolean),
    },
    cart: {
      findUnique: async (a: any) => db.carts.get(a.where.id) ?? null,
      update: (a: any) => db.cartUpdate(a),
    },
    checkout: { findUnique: async (a: any) => db.checkouts.get(a.where.id) ?? null },
  },
  forMerchant: () => {
    throw new Error("no database in unit tests");
  },
  default: {},
}));

const { handleMcp } = await import("../app/modules/protocols/mcp/server.server");
const { cartScope, guestCheckoutMerchant, requireBuyer } = await import("../app/modules/tools/scope.server");
const { CommerceError } = await import("../app/modules/commerce/errors");

const merchant = (id: string, name: string) => ({
  id,
  name,
  shopDomain: `${id}.myshopify.com`,
  status: "ACTIVE",
  settings: { merchantId: id, aiShoppingEnabled: true, widgetEnabled: true, mcpEnabled: true },
});

const auth = (merchantId: string, scopes: string[] = ["cart:read", "cart:write", "checkout:create"]) => ({
  tokenId: "t1",
  customerId: "cust_1",
  merchantId,
  sessionId: "cs_1",
  clientId: "client_1",
  scopes,
});

const ctx = { surface: "own_mcp" as const, channel: "MCP" as const, ip: "203.0.113.9" };
const META = "https://app.example.test/.well-known/oauth-protected-resource/mcp";

async function rpc(body: unknown, c: Record<string, unknown> = {}, withAuth = true) {
  const req = new Request("https://app.example.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await handleMcp(req, { ...ctx, buyerLogin: "oauth", ...c } as any, withAuth ? { metadataUrl: META } : null);
  return res.json() as Promise<any>;
}

beforeEach(() => {
  db.merchants.clear();
  db.variants.clear();
  db.carts.clear();
  db.checkouts.clear();
  db.merchants.set("m_a", merchant("m_a", "Shop A"));
  db.merchants.set("m_b", merchant("m_b", "Shop B"));
  db.variants.set("var_a", { id: "var_a", merchantId: "m_a" });
  db.variants.set("var_b", { id: "var_b", merchantId: "m_b" });
  db.agentActionCreate.mockClear();
  db.cartUpdate.mockClear();
});

describe("MCP tools/list with buyer login", () => {
  it("marks browsing, guest carts, checkout and orders as login optional, the profile as login only", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = Object.fromEntries(r.result.tools.map((t: any) => [t.name, t]));
    expect(byName.search_products.securitySchemes[0]).toEqual({ type: "noauth" });
    expect(byName.search_stores.securitySchemes[0]).toEqual({ type: "noauth" });
    expect(byName.create_cart.securitySchemes.map((s: any) => s.type)).toEqual(["noauth", "oauth2"]);
    expect(byName.create_checkout.securitySchemes.map((s: any) => s.type)).toEqual(["noauth", "oauth2"]);
    expect(byName.create_cart.securitySchemes[1].scopes).toEqual(expect.arrayContaining(["cart:write", "checkout:create"]));
    expect(byName.create_cart.securitySchemes[1].scopes).not.toContain("orders:read");
    expect(byName.track_order.securitySchemes.map((s: any) => s.type)).toEqual(["noauth", "oauth2"]);
    expect(byName.track_order.securitySchemes[1].scopes).toContain("orders:read");
    expect(byName.get_customer_profile.securitySchemes).toEqual([{ type: "oauth2", scopes: expect.any(Array) }]);
    expect(byName.create_cart._meta.securitySchemes).toEqual(byName.create_cart.securitySchemes);
  });

  it("the same on one store's endpoint", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { merchantId: "m_a" });
    const byName = Object.fromEntries(r.result.tools.map((t: any) => [t.name, t]));
    expect(byName.create_cart.securitySchemes.map((s: any) => s.type)).toEqual(["noauth", "oauth2"]);
    expect(byName.search_products.securitySchemes[0]).toEqual({ type: "noauth" });
  });

  it("without buyer login (store-domain MCP), no schemes and no profile tool", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { buyerLogin: "none" }, false);
    const names = r.result.tools.map((t: any) => t.name);
    expect(names).not.toContain("get_customer_profile");
    expect(r.result.tools[0].securitySchemes).toBeUndefined();
  });
});

describe("MCP tools/call asks for the login", () => {
  it("an order lookup without a login returns the challenge for the AI app", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "track_order", arguments: { order_name: "#1001", email: "a@example.com" } } });
    expect(r.result.isError).toBe(true);
    expect(r.result.structuredContent).toMatchObject({ code: "AUTH_REQUIRED", login_required: true });
    const challenge = r.result._meta["mcp/www_authenticate"][0];
    expect(challenge).toContain(`resource_metadata="${META}"`);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toMatch(/scope="[^"]*orders:read/);
    // Logged as denied, without personal data.
    expect(JSON.stringify(db.agentActionCreate.mock.calls.at(-1)?.[0])).toContain("AUTH_REQUIRED");
  });

  it("a buyer logged in to Shop A cannot use Shop B's items", async () => {
    const r = await rpc(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_cart", arguments: { lines: [{ variant_id: "var_b", quantity: 1 }] } } },
      { auth: auth("m_a") },
    );
    expect(r.result.structuredContent.code).toBe("AUTH_REQUIRED");
    expect(r.result.structuredContent.error).toMatch(/another store/);
  });
});

describe("requireBuyer", () => {
  it("lets a guest make a cart and check out at every store", async () => {
    for (const scope of ["cart:read", "cart:write", "checkout:create"] as const) {
      await expect(requireBuyer("m_a", { ...ctx, buyerLogin: "oauth" }, scope)).resolves.toBeUndefined();
      await expect(requireBuyer("m_b", { ...ctx, buyerLogin: "none" }, scope)).resolves.toBeUndefined();
    }
  });
  it("asks for a login for orders at every store", async () => {
    await expect(requireBuyer("m_a", { ...ctx, buyerLogin: "oauth" }, "orders:read")).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(requireBuyer("m_b", { ...ctx, buyerLogin: "oauth" }, "orders:read")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      publicMessage: "Please log in with your Shop B store account first.",
    });
  });
  it("asks for a login when no store is known yet (order lookup on the all-stores endpoint)", async () => {
    await expect(requireBuyer(null, { ...ctx, buyerLogin: "oauth" }, "orders:read")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      details: { reason: "login", scope: "orders:read" },
    });
  });
  it("refuses orders on the store-domain MCP, where no login is possible", async () => {
    await expect(requireBuyer("m_a", { ...ctx, buyerLogin: "none" }, "orders:read")).rejects.toMatchObject({ code: "DENIED" });
  });
  it("does not apply to surfaces without buyer login (store chat, partner API)", async () => {
    await expect(requireBuyer("m_a", { surface: "own_widget", channel: "WIDGET" }, "cart:write")).resolves.toBeUndefined();
  });
  it("needs the scope in the token", async () => {
    await expect(requireBuyer("m_a", { ...ctx, buyerLogin: "oauth", auth: auth("m_a", ["cart:read"]) }, "cart:write")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      details: { reason: "scope", scope: "cart:write" },
    });
    await expect(requireBuyer("m_a", { ...ctx, buyerLogin: "oauth", auth: auth("m_a") }, "cart:write")).resolves.toBeUndefined();
  });
  it("the profile needs a login too", async () => {
    await expect(requireBuyer("m_b", { ...ctx, buyerLogin: "oauth" }, "customer:authenticate")).rejects.toBeInstanceOf(CommerceError);
  });
});

describe("cart ownership", () => {
  it("a logged-in buyer's cart is theirs only", async () => {
    db.carts.set("cart_x", { id: "cart_x", merchantId: "m_a", customerId: "cust_2" });
    await expect(cartScope("cart_x", { ...ctx, buyerLogin: "oauth", auth: auth("m_a") }, "cart:read")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("is hidden from callers without the buyer's login", async () => {
    db.carts.set("cart_y", { id: "cart_y", merchantId: "m_b", customerId: "cust_1" });
    await expect(cartScope("cart_y", { ...ctx, buyerLogin: "oauth" }, "cart:read")).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    // Surfaces without buyer login (store chat) do not see it either.
    await expect(cartScope("cart_y", { surface: "own_widget", channel: "WIDGET" }, "cart:read")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("an anonymous cart is taken over by the buyer at first use", async () => {
    db.carts.set("cart_z", { id: "cart_z", merchantId: "m_a", customerId: null });
    await expect(cartScope("cart_z", { ...ctx, buyerLogin: "oauth", auth: auth("m_a") }, "cart:read")).resolves.toBe("m_a");
    expect(db.cartUpdate).toHaveBeenCalledWith({ where: { id: "cart_z" }, data: { customerId: "cust_1" } });
  });
});

describe("guest orders", () => {
  it("a guest checkout's order can be looked up by its checkout_id, a logged-in buyer's cannot", async () => {
    db.checkouts.set("co_guest", { id: "co_guest", merchantId: "m_a", customerId: null });
    db.checkouts.set("co_buyer", { id: "co_buyer", merchantId: "m_a", customerId: "cust_1" });
    await expect(guestCheckoutMerchant("co_guest", { ...ctx, buyerLogin: "oauth" })).resolves.toBe("m_a");
    await expect(guestCheckoutMerchant("co_buyer", { ...ctx, buyerLogin: "oauth" })).resolves.toBeNull();
    await expect(guestCheckoutMerchant("co_missing", { ...ctx, buyerLogin: "oauth" })).resolves.toBeNull();
    // Not from the store this endpoint is for.
    await expect(guestCheckoutMerchant("co_guest", { ...ctx, buyerLogin: "oauth", merchantId: "m_b" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("a logged-in buyer's cart asks a caller without the login to log in again", async () => {
    db.carts.set("cart_w", { id: "cart_w", merchantId: "m_a", customerId: "cust_1" });
    await expect(cartScope("cart_w", { ...ctx, buyerLogin: "oauth" }, "cart:write")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      details: { reason: "login", scope: "cart:write" },
    });
  });
});

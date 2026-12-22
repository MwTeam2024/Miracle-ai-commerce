import { beforeEach, describe, expect, it, vi } from "vitest";

// No database in unit tests: agent_actions writes go to this mock.
const { agentActionCreate } = vi.hoisted(() => ({ agentActionCreate: vi.fn(async (_args: unknown) => ({})) }));
vi.mock("../app/db.server", () => ({
  systemDb: { agentAction: { create: (args: unknown) => agentActionCreate(args) } },
  forMerchant: () => {
    throw new Error("no database in unit tests");
  },
  default: {},
}));

const { TOOLS, executeTool, impressionsByStore, redact, toolList } = await import("../app/modules/tools/registry.server");
const { handleMcp } = await import("../app/modules/protocols/mcp/server.server");

const SPEC_TOOLS = [
  "search_products",
  "get_product_details",
  "compare_products",
  "recommend_products",
  "check_inventory",
  "get_product_variants",
  "create_cart",
  "update_cart",
  "get_cart",
  "apply_discount",
  "estimate_shipping",
  "create_checkout",
  "track_order",
  "retrieve_order_details",
  "get_store_policies",
];

const ctx = { surface: "own_mcp" as const, channel: "MCP" as const, ip: "203.0.113.7" };

beforeEach(() => agentActionCreate.mockClear());

describe("tool registry", () => {
  it("offers every tool from the spec, once", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(SPEC_TOOLS));
    expect(new Set(names).size).toBe(names.length);
  });

  it("describes every tool with an object JSON schema", () => {
    for (const t of toolList()) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema).not.toHaveProperty("$schema");
    }
  });

  it("marks tools that change something as write tools", () => {
    const write = new Set(TOOLS.filter((t) => t.write).map((t) => t.name));
    for (const name of ["create_cart", "update_cart", "apply_discount", "create_checkout", "confirm_checkout", "cancel_checkout"]) expect(write.has(name)).toBe(true);
    for (const name of ["search_products", "get_product_details", "get_store_policies", "track_order"]) expect(write.has(name)).toBe(false);
  });

  it("rejects unknown tools without logging", async () => {
    const r = await executeTool("drop_tables", {}, ctx);
    expect(r).toEqual({ ok: false, error: { code: "UNKNOWN_TOOL", message: "Unknown tool: drop_tables" } });
    expect(agentActionCreate).not.toHaveBeenCalled();
  });

  it("rejects invalid input and logs it without personal data", async () => {
    const r = await executeTool("create_checkout", { cart_id: 5, cod_details: { phone: "9876543210", name: "Asha" } }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("INVALID_INPUT");
    expect(agentActionCreate).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(agentActionCreate.mock.calls[0][0]);
    expect(logged).toContain("INVALID_INPUT");
    expect(logged).not.toContain("9876543210");
    expect(logged).not.toContain("Asha");
  });
});

describe("redact and impressions", () => {
  it("hides personal fields at any depth and shortens long text", () => {
    expect(redact({ query: "shoes", cod_details: { phone: "1" }, nested: { email: "a@b.com", empty: { otp: "" } }, long: "x".repeat(400) })).toEqual({
      query: "shoes",
      cod_details: "[redacted]",
      nested: { email: "[redacted]", empty: { otp: "" } },
      long: "x".repeat(300),
    });
  });

  it("counts shown products per store", () => {
    const counts = impressionsByStore({ results: [{ store: { id: "m1" } }, { store: { id: "m2" } }, { store: { id: "m1" } }, {}] });
    expect(Object.fromEntries(counts)).toEqual({ m1: 2, m2: 1 });
    expect(impressionsByStore(null).size).toBe(0);
  });
});

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://app.example.test/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("MCP server", () => {
  it("initializes with the client's protocol version, or our newest", async () => {
    const res = await handleMcp(rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }), ctx);
    const body = await res.json();
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.instructions).toContain("buyer_confirmed");
    const other = await (await handleMcp(rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }), ctx)).json();
    expect(other.result.protocolVersion).toBe("2025-11-25");
  });

  it("lists the tools with schemas and hints", async () => {
    const body = await (await handleMcp(rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }), ctx)).json();
    const search = body.result.tools.find((t: any) => t.name === "search_products");
    expect(search.inputSchema.type).toBe("object");
    expect(search.annotations.readOnlyHint).toBe(true);
    expect(body.result.tools.find((t: any) => t.name === "cancel_checkout").annotations.destructiveHint).toBe(true);
  });

  it("answers notifications with 202 and bad JSON with a parse error", async () => {
    expect((await handleMcp(rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), ctx)).status).toBe(202);
    const bad = await handleMcp(rpc("{not json"), ctx);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe(-32700);
  });

  it("handles batches, unknown methods, unknown tools and invalid requests", async () => {
    const res = await handleMcp(
      rpc([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "nope" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drop_tables", arguments: {} } },
        { id: 4, method: "ping" },
      ]),
      ctx,
    );
    const replies = await res.json();
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found: nope" } },
      { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Unknown tool: drop_tables" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    ]);
  });

  it("returns tool errors as tool results, not protocol errors", async () => {
    const body = await (await handleMcp(rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_cart", arguments: {} } }), ctx)).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.code).toBe("INVALID_INPUT");
  });

  it("refuses large bodies", async () => {
    const res = await handleMcp(rpc({ jsonrpc: "2.0", id: 6, method: "ping", params: { pad: "x".repeat(300 * 1024) } }), ctx);
    expect(res.status).toBe(413);
  });
});

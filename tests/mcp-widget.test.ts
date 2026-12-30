import { describe, expect, it, vi } from "vitest";

// No database in unit tests (the MCP server imports the tool registry, which logs to agent_actions).
vi.mock("../app/db.server", () => ({
  systemDb: { agentAction: { create: async () => ({}) } },
  forMerchant: () => {
    throw new Error("no database in unit tests");
  },
  default: {},
}));

const { handleMcp } = await import("../app/modules/protocols/mcp/server.server");
const { WIDGET_HTML, WIDGET_MIME, WIDGET_URI, toolUiMeta } = await import("../app/modules/protocols/mcp/widget");

const ctx = { surface: "own_mcp" as const, channel: "MCP" as const, ip: "203.0.113.7" };
const call = async (body: unknown) =>
  (
    await handleMcp(
      new Request("https://app.example.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      ctx,
    )
  ).json();

describe("in-chat cards (MCP Apps)", () => {
  it("declares resources and links the shopping tools to the card", async () => {
    const init = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.result.capabilities.resources).toBeDefined();

    const { result } = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const byName = new Map(result.tools.map((t: any) => [t.name, t]));
    for (const name of ["search_products", "get_product_details", "create_cart", "get_cart", "create_checkout", "confirm_checkout"]) {
      const meta = (byName.get(name) as any)._meta;
      expect(meta.ui.resourceUri).toBe(WIDGET_URI);
      expect(meta["openai/outputTemplate"]).toBe(WIDGET_URI);
      expect(meta["openai/toolInvocation/invoking"].length).toBeLessThanOrEqual(64);
    }
    // Only confirm_checkout may be called by the card itself (the Cash on Delivery code box).
    const confirm = (byName.get("confirm_checkout") as any)._meta;
    expect(confirm.ui.visibility).toEqual(["model", "app"]);
    expect(confirm["openai/widgetAccessible"]).toBe(true);
    expect((byName.get("create_checkout") as any)._meta["openai/widgetAccessible"]).toBeUndefined();
    // Tools without a card carry no UI link.
    expect((byName.get("get_store_policies") as any)._meta).toBeUndefined();
    expect(toolUiMeta("cancel_checkout")).toBeUndefined();
  });

  it("lists and serves the card as an MCP Apps HTML resource", async () => {
    const list = await call({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(list.result.resources).toEqual([expect.objectContaining({ uri: WIDGET_URI, mimeType: WIDGET_MIME })]);

    const read = await call({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: WIDGET_URI } });
    const [content] = read.result.contents;
    expect(content.mimeType).toBe("text/html;profile=mcp-app");
    expect(content.text).toBe(WIDGET_HTML);
    expect(content._meta.ui.domain).toBe("https://app.example.test");
    expect(content._meta.ui.csp.resourceDomains).toContain("https://cdn.shopify.com");
    expect(content._meta.ui.csp.connectDomains).toEqual([]);

    const missing = await call({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://other/x.html" } });
    expect(missing.error.code).toBe(-32002);
    const templates = await call({ jsonrpc: "2.0", id: 6, method: "resources/templates/list" });
    expect(templates.result.resourceTemplates).toEqual([]);
  });

  it("builds the card from text only, with one inline script and no outside code", () => {
    expect(WIDGET_HTML.startsWith("<!doctype html>")).toBe(true);
    expect(WIDGET_HTML.match(/<script/g)).toHaveLength(1);
    expect(WIDGET_HTML).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    expect(WIDGET_HTML).not.toMatch(/<script[^>]+src=|<link[^>]+href=|fetch\(|XMLHttpRequest/);
    // String.raw kept the regular expressions intact.
    expect(WIDGET_HTML).toContain(String.raw`/^https:\/\//i`);
    expect(WIDGET_HTML).toContain(String.raw`replace(/\D/g, "")`);
  });

  it("has a script that parses", () => {
    const script = WIDGET_HTML.slice(WIDGET_HTML.indexOf("<script>") + 8, WIDGET_HTML.indexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
  });
});

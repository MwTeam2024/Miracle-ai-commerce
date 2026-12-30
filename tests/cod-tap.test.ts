import { beforeEach, describe, expect, it, vi } from "vitest";

// "Place order" on the chat card (development stores): only the buyer's tap places the order, never the assistant.
const h = vi.hoisted(() => ({ checkout: null as any, dev: true, updateMany: vi.fn(), createDraft: vi.fn(), completeDraft: vi.fn(), create: vi.fn() }));
const merchantRow = () => ({ id: "m1", name: "Demo", shopDomain: "demo.myshopify.com", isDevStore: h.dev, status: "ACTIVE", settings: { aiShoppingEnabled: true, mcpEnabled: true } });
vi.mock("../app/db.server", () => {
  const checkout = {
    findUnique: async () => h.checkout && { ...h.checkout, merchant: { isDevStore: h.dev } },
    updateMany: h.updateMany,
    update: async ({ data }: any) => Object.assign(h.checkout, data),
  };
  const items = [{ shopifyVariantId: 1n, quantity: 1, titleSnapshot: "Cleanser" }];
  return {
    systemDb: {
      checkout,
      agentAction: { create: h.create },
      merchant: { findUnique: async () => merchantRow(), findUniqueOrThrow: async () => merchantRow() },
      order: { findFirst: async () => ({ name: "#1005", financialStatus: "PENDING" }) },
    },
    forMerchant: () => ({ checkout, cart: { findUnique: async () => ({ id: "cart_1", items, discountCodes: [] }), update: async () => ({}) }, auditLog: { create: async () => ({}) } }),
    default: {},
  };
});
vi.mock("../app/modules/merchants/access.server", async (original) => ({ ...(await original<object>()), adminFor: async () => ({}) }));
vi.mock("../app/modules/commerce/orders.server", async (original) => ({ ...(await original<object>()), recordOrderFromCheckout: async () => ({}) }));
vi.mock("../app/modules/payments/draft-orders.server", async (original) => ({
  ...(await original<object>()),
  draftBasics: async () => ({ currency: "INR", fulfillmentTermsId: "t" }),
  createDraft: h.createDraft,
  completeDraft: h.completeDraft,
  deleteDraft: async () => undefined,
}));

const { codTapFor } = await import("../app/modules/commerce/checkout.server");
const { TAP_META } = await import("../app/modules/commerce/cod-confirm");
const { encrypt } = await import("../app/modules/security/crypto.server");
const { TOOLS, executeTool, redact, toolList } = await import("../app/modules/tools/registry.server");
const { handleMcp } = await import("../app/modules/protocols/mcp/server.server");
const { WIDGET_HTML } = await import("../app/modules/protocols/mcp/widget");

const ID = "chk_abcdefghijklmnopqrstuvwx";
const later = () => new Date(Date.now() + 60_000);
const ctx = { surface: "own_mcp" as const, channel: "MCP" as const, merchantId: "m1", ip: "203.0.113.9" };
const tapCall = (tap_token: string, over: object = {}) => executeTool("place_cod_order", { checkout_id: ID, tap_token }, { ...ctx, ip: `203.0.113.${Math.random()}`, ...over });

beforeEach(async () => {
  h.dev = true;
  const address = { firstName: "Asha", lastName: "Verma", address1: "12 MG Road", city: "Ludhiana", stateName: "Punjab", stateCode: "PB", zip: "141001", phone: "+919876543210", phoneMasked: "+91 ******3210", email: "asha@example.com" };
  h.checkout = { id: ID, merchantId: "m1", cartId: "cart_1", customerId: null, mode: "COD_DRAFT_ORDER", channel: "MCP", platformKey: "own_mcp", status: "AWAITING_CONFIRMATION", currency: "INR", total: "18", subtotal: "18", shippingTotal: "0", taxTotal: "0", otpHash: "hash-1", otpExpiresAt: later(), expiresAt: later(), buyerDataEnc: await encrypt(JSON.stringify(address), ID) };
  h.updateMany.mockReset().mockImplementation(async ({ where, data }: any) => {
    if (h.checkout.otpHash !== where.otpHash) return { count: 0 };
    Object.assign(h.checkout, data);
    return { count: 1 };
  });
  h.createDraft.mockReset().mockResolvedValue({ id: "gid://shopify/DraftOrder/9", totals: { total: "18", currency: "INR" } });
  h.completeDraft.mockReset().mockResolvedValue({ id: "gid://shopify/Order/5", name: "#1005", displayFinancialStatus: "PENDING", totalPriceSet: { shopMoney: { amount: "18", currencyCode: "INR" } } });
});

describe("placing the order with a tap", () => {
  it("places it once, tagged as unconfirmed", async () => {
    const tap = (await codTapFor(ID))!;
    expect(tap.deliver_to).toContain("12 MG Road, Ludhiana");
    expect(tap.deliver_to).not.toContain("9876543210");
    const r = await tapCall(tap.tap_token);
    expect(r).toMatchObject({ ok: true, data: { status: "COMPLETED", order: { name: "#1005" } } });
    expect(h.createDraft.mock.calls[0][1].tags).toContain("COD: Unconfirmed");
    expect(h.createDraft.mock.calls[0][1].note).toContain("NOT verified");
    expect(await tapCall(tap.tap_token)).toMatchObject({ ok: true, data: { order: { name: "#1005" } } });
    expect(h.createDraft).toHaveBeenCalledTimes(1);
  });

  it("makes one order from two taps at the same moment", async () => {
    const { tap_token } = (await codTapFor(ID))!;
    await Promise.all([tapCall(tap_token), tapCall(tap_token)]);
    expect(h.createDraft).toHaveBeenCalledTimes(1);
  });

  it("refuses a guessed token, an old one, an expired request, a live store and other surfaces", async () => {
    const { tap_token } = (await codTapFor(ID))!;
    expect(await tapCall("x".repeat(43))).toMatchObject({ ok: false, error: { code: "DENIED" } });
    expect(await tapCall(tap_token, { channel: "API", surface: "api" })).toMatchObject({ ok: false, error: { code: "DENIED" } });
    h.checkout.otpHash = "hash-2"; // a new code was sent
    expect(await tapCall(tap_token)).toMatchObject({ ok: false, error: { code: "DENIED" } });
    h.checkout.otpHash = "hash-1";
    h.checkout.otpExpiresAt = new Date(0);
    expect(await tapCall(tap_token)).toMatchObject({ ok: false, error: { code: "EXPIRED" } });
    expect(await codTapFor(ID)).toBeNull();
    h.checkout.otpExpiresAt = later();
    h.dev = false;
    expect(await tapCall(tap_token)).toMatchObject({ ok: false, error: { code: "DENIED" } });
    expect(await codTapFor(ID)).toBeNull();
    expect(h.createDraft).not.toHaveBeenCalled();
  });

  it("is hidden from every model, and its token from the logs", async () => {
    expect(toolList().map((t) => t.name)).not.toContain("place_cod_order");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const { result } = await (await handleMcp(new Request("https://app.example.test/mcp", { method: "POST", body }), ctx)).json();
    expect(result.tools.find((t: any) => t.name === "place_cod_order")._meta.ui).toEqual({ visibility: ["app"] });
    expect(redact({ tap_token: "secret" })).toEqual({ tap_token: "[redacted]" });
  });

  it("gives the token to the card in _meta only, never in what the model reads", async () => {
    const tool = TOOLS.find((t) => t.name === "create_checkout")!;
    const run = vi.spyOn(tool, "run").mockResolvedValue({ checkout_id: ID, status: "AWAITING_CONFIRMATION" });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { cart_id: "cart_1", payment_method: "cod", buyer_confirmed: true } } });
    const { result } = await (await handleMcp(new Request("https://app.example.test/mcp", { method: "POST", body }), ctx)).json();
    run.mockRestore();
    const token = result._meta[TAP_META].tap_token;
    expect(token.length).toBeGreaterThan(40);
    expect(JSON.stringify([result.content, result.structuredContent])).not.toContain(token);
  });
});

describe("the card", () => {
  type El = { tag: string; textContent: string; children: El[]; onclick?: () => void; disabled?: boolean; [k: string]: any };
  const el = (tag: string): El => {
    const e: any = { tag, children: [], own: "", setAttribute() {}, appendChild(c: El) { this.children.push(c); return c; }, getBoundingClientRect: () => ({ width: 1, height: 1 }) };
    Object.defineProperty(e, "textContent", { get() { return this.own + this.children.map((c: El) => c.textContent).join(" "); }, set(v) { this.own = v; this.children = []; } });
    return e;
  };
  const find = (e: El, label: string): El | undefined => (e.tag === "button" && e.textContent === label ? e : e.children.map((c) => find(c, label)).find(Boolean));
  const view = { checkout_id: ID, method: "cod", status: "AWAITING_CONFIRMATION", total_text: "₹18", confirm_url: "https://app.example.test/x" };
  const meta = { [TAP_META]: { checkout_id: ID, tap_token: "tok", deliver_to: "Asha, 12 MG Road" } };
  const run = (openai: object) => {
    const root = el("div");
    const window: any = { openai, addEventListener() {} };
    window.parent = window;
    const script = WIDGET_HTML.slice(WIDGET_HTML.indexOf("<script>") + 8, WIDGET_HTML.indexOf("</script>"));
    new Function("window", "document", script)(window, { getElementById: () => root, createElement: el, documentElement: el("html") });
    return root;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it.each([["ChatGPT's wrapper", { mcp_tool_result: { _meta: meta } }], ["plain _meta", meta]])("shows the address and places the order on tap (%s)", async (_n, toolResponseMetadata) => {
    const callTool = vi.fn(async () => ({ structuredContent: { ...view, status: "COMPLETED", order: { name: "#1005" } } }));
    const root = run({ toolOutput: view, toolResponseMetadata, callTool, sendFollowUpMessage: async () => ({}) });
    expect(root.textContent).toContain("Deliver to: Asha, 12 MG Road");
    expect(callTool).not.toHaveBeenCalled();
    find(root, "Place order")!.onclick!();
    await settle();
    expect(callTool).toHaveBeenCalledWith("place_cod_order", { checkout_id: ID, tap_token: "tok" });
    expect(root.textContent).toContain("Order #1005");
  });

  it("offers a retry and the code page when the host stops the call", async () => {
    const root = run({ toolOutput: view, toolResponseMetadata: meta, callTool: async () => Promise.reject(new Error("blocked")) });
    expect(find(root, "Confirm with a code")).toBeUndefined();
    find(root, "Place order")!.onclick!();
    await settle();
    expect(find(root, "Place order")!.disabled).toBe(false);
    expect(find(root, "Confirm with a code")).toBeDefined();
  });

  it("shows the code page when there is no token, or it is for another checkout", () => {
    for (const m of [undefined, { [TAP_META]: { checkout_id: "chk_other", tap_token: "tok" } }]) {
      const root = run({ toolOutput: view, toolResponseMetadata: m });
      expect(find(root, "Place order")).toBeUndefined();
      expect(find(root, "Enter code and place order")).toBeDefined();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommerceError } from "../app/modules/commerce/errors";

// The page where a buyer confirms a Cash on Delivery order started in an outside AI app. No database here.
const { confirmCheckout, getCheckout, findFirst } = vi.hoisted(() => ({ confirmCheckout: vi.fn(), getCheckout: vi.fn(), findFirst: vi.fn() }));
vi.mock("../app/db.server", () => ({
  systemDb: { agentAction: { create: async () => ({}) } },
  forMerchant: () => ({ checkout: { findFirst } }),
  default: {},
}));
vi.mock("../app/modules/commerce/checkout.server", async (original) => ({ ...(await original<object>()), confirmCheckout, getCheckout }));
vi.mock("../app/modules/protocols/link/aipage.server", () => ({
  aiPageMerchant: async () => ({ id: "m1", name: "Test Store", shopDomain: "test.myshopify.com", primaryDomain: null, isDevStore: true, settings: { codOtpMode: "test" } }),
  aiPageUrl: () => "https://app.example.test/ai/test.myshopify.com",
  codTestMode: () => true,
  storeUrlOf: () => "https://test.myshopify.com",
}));

const { loader, action } = await import("../app/routes/ai.$shop_.confirm");
const { codConfirmPrompt, codConfirmUrl } = await import("../app/modules/commerce/cod-confirm");
const { handleMcp } = await import("../app/modules/protocols/mcp/server.server");

const ID = "chk_abcdefghijklmnopqrstuvwx";
const URL_ = codConfirmUrl("https://app.example.test", "test.myshopify.com", ID);
const waiting = { checkout_id: ID, store: { id: "m1", name: "Test Store" }, method: "cod", status: "AWAITING_CONFIRMATION", total: "18", total_text: "₹18", order: null, next_step: "" };
const done = { ...waiting, status: "COMPLETED", order: { name: "#1004", financial_status: "PENDING" } };

let ip = 0;
const headers = () => ({ "x-forwarded-for": `198.51.100.${++ip}` });
const get = (url = URL_) => loader({ request: new Request(url, { headers: headers() }), params: { shop: "test.myshopify.com" } } as never) as Promise<Response>;
const post = (fields: Record<string, string>) =>
  action({ request: new Request(URL_, { method: "POST", headers: headers(), body: new URLSearchParams(fields) }), params: { shop: "test.myshopify.com" } } as never) as Promise<Response>;

beforeEach(() => {
  confirmCheckout.mockReset();
  getCheckout.mockReset().mockResolvedValue(waiting);
  findFirst.mockReset().mockResolvedValue({ expiresAt: new Date(Date.now() + 60_000), cart: { items: [{ titleSnapshot: "Face <Cleanser>", quantity: 2 }] } });
});

describe("Cash on Delivery confirmation page", () => {
  it("shows the items, the total and the code box, and changes nothing", async () => {
    const res = await get();
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("Face &lt;Cleanser&gt; × 2");
    expect(html).toContain("₹18");
    expect(html).toContain('autocomplete="one-time-code"');
    expect(html).toContain("/ai/test.myshopify.com/confirm?checkout=");
    expect(confirmCheckout).not.toHaveBeenCalled();
  });

  it("places the order only with a 6-digit code typed on the page", async () => {
    expect((await post({ step: "confirm", code: "12" })).status).toBe(400);
    expect(confirmCheckout).not.toHaveBeenCalled();
    confirmCheckout.mockResolvedValue(done);
    const html = await (await post({ step: "confirm", code: "123 456" })).text();
    expect(confirmCheckout).toHaveBeenCalledWith({ checkoutId: ID, merchantId: "m1", otp: "123456" });
    expect(html).toContain("Order #1004");
  });

  it("asks again after a wrong code and stops when the request is closed", async () => {
    confirmCheckout.mockRejectedValueOnce(new CommerceError("OTP_WRONG", "That code is not right."));
    const again = await post({ step: "confirm", code: "000000" });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("That code is not right.");
    // No more new codes: the last code still works, so the box stays.
    confirmCheckout.mockRejectedValueOnce(new CommerceError("OTP_LIMIT", "Too many codes were sent."));
    expect(await (await post({ step: "resend" })).text()).toContain('name="code"');
    confirmCheckout.mockRejectedValueOnce(new CommerceError("OTP_LIMIT", "Too many wrong codes."));
    getCheckout.mockResolvedValueOnce(waiting).mockResolvedValueOnce({ ...waiting, status: "CANCELLED" });
    const closed = await post({ step: "confirm", code: "000000" });
    expect(closed.status).toBe(409);
    expect(await closed.text()).not.toContain('name="code"');
  });

  it("sends a new code on request", async () => {
    confirmCheckout.mockResolvedValue(waiting);
    expect(await (await post({ step: "resend" })).text()).toContain("A new code was sent.");
    expect(confirmCheckout).toHaveBeenCalledWith({ checkoutId: ID, merchantId: "m1", resend: true });
  });

  it("does not place a finished order twice, and refuses other links", async () => {
    getCheckout.mockResolvedValue(done);
    expect(await (await post({ step: "confirm", code: "123456" })).text()).toContain("Order #1004");
    expect(confirmCheckout).not.toHaveBeenCalled();
    getCheckout.mockResolvedValue({ ...waiting, method: "online" });
    expect((await get()).status).toBe(404);
    expect((await get("https://app.example.test/ai/test.myshopify.com/confirm?checkout=x")).status).toBe(404);
    getCheckout.mockResolvedValue(waiting);
    findFirst.mockResolvedValue({ expiresAt: new Date(0), cart: null });
    expect((await get()).status).toBe(409);
  });
});

describe("outside AI apps never handle the code", () => {
  it("get a link and are told not to ask for the code", () => {
    const p = codConfirmPrompt(URL_, false);
    expect(p.confirm_url).toBe(URL_);
    expect(p.next_step).toMatch(/^Give the buyer confirm_url.*Never ask for the code/);
    expect(codConfirmPrompt(URL_, true).next_step).toMatch(/you cannot place the order.*Only if they see no card/);
  });

  it("see confirm_checkout without a field for it", async () => {
    const req = new Request("https://app.example.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const { result } = await (await handleMcp(req, { surface: "own_mcp", channel: "MCP", ip: "203.0.113.7" })).json();
    const tool = result.tools.find((t: { name: string }) => t.name === "confirm_checkout");
    expect(Object.keys(tool.inputSchema.properties)).toEqual(["checkout_id"]);
    expect(tool.description).not.toMatch(/6-digit/);
  });
});

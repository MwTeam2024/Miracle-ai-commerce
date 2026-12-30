import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeTool } = vi.hoisted(() => ({ executeTool: vi.fn() }));
vi.mock("../app/modules/tools/registry.server", () => ({ executeTool }));

import {
  codCheckoutStep,
  isCheckoutId,
  startCodOrder,
} from "../app/modules/protocols/link/cod-link.server";
import {
  COD_FIELDS,
  EMPTY_FIELDS,
  FILL_JS,
  codCodeHtml,
  codDoneHtml,
  codFormHtml,
  readCodFields,
} from "../app/modules/protocols/link/cod-page";

const ACTION =
  "https://app.example.test/ai/demo.myshopify.com/buy?v=cmvariant00001&q=2&pay=cod";
const FIELDS = {
  name: "Asha Verma",
  phone: "9876543210",
  address: "12 MG Road",
  city: "Pune",
  state: "Maharashtra",
  pin: "411005",
  email: "asha@example.com",
};

describe("details page", () => {
  const html = codFormHtml({
    storeName: "Demo <Store>",
    storeUrl: "https://demo.myshopify.com",
    itemName: "Cleanser (250 ml)",
    imageUrl: null,
    price: "25.00",
    currency: "INR",
    qty: 2,
    values: EMPTY_FIELDS,
    actionUrl: ACTION,
    onlineUrl: `${ACTION.replace("pay=cod", "pay=online")}&utm_source=chatgpt.com`,
    nonce: "n0nce",
  });

  it("shows the item and total and posts the details to our own page, not in the URL", () => {
    expect(html).toContain("Cleanser (250 ml)");
    expect(html).toContain("₹25 each");
    expect(html).toContain('<option value="2" selected>2</option>'); // the quantity from the link, changeable
    expect(html).toContain(
      `<form method="post" action="${ACTION.replace(/&/g, "&amp;")}"`,
    );
    expect(html).toContain('<input type="hidden" name="step" value="send">');
    expect(html).toContain("Send code");
    expect(html).toContain("Demo &lt;Store&gt;");
  });

  it("has every delivery field with browser autofill, and the fill script under the nonce", () => {
    for (const f of COD_FIELDS)
      expect(html).toContain(`id="f-${f.key}" name="${f.key}"`);
    expect(html).toContain('autocomplete="tel-national"');
    expect(html).toContain('<script nonce="n0nce">');
    // the summary for details from the chat starts hidden: without script the buyer sees the full form
    expect(html).toContain('<div id="from-chat" hidden>');
    expect(html).toContain('<div id="fields">');
  });

  it("links to the store's checkout for paying online", () => {
    const online = `${ACTION.replace("pay=cod", "pay=online")}&utm_source=chatgpt.com`;
    expect(html).toContain(
      `<a id="pay-online" href="${online.replace(/&/g, "&amp;")}">`,
    );
  });

  it("keeps what the buyer typed after an error, escaped", () => {
    const again = codFormHtml({
      storeName: "S",
      storeUrl: "https://s.example",
      itemName: "I",
      imageUrl: null,
      price: "1",
      currency: "INR",
      qty: 1,
      values: { ...FIELDS, address: '12 "MG" <Road>' },
      actionUrl: ACTION,
      onlineUrl: null,
      nonce: "n",
      error: "Please give the 6-digit pincode.",
    });
    expect(again).toContain('value="12 &quot;MG&quot; &lt;Road&gt;"');
    expect(again).toContain(
      '<p class="error" role="alert">Please give the 6-digit pincode.</p>',
    );
    expect(again).not.toContain('id="pay-online"');
  });

  it("reads the posted form, trimmed and cut to each field's length", () => {
    const form = new FormData();
    form.set("name", "  Asha   Verma ");
    form.set("pin", "411005");
    form.set("address", "x".repeat(500));
    const f = readCodFields(form);
    expect(f.name).toBe("Asha Verma");
    expect(f.pin).toBe("411005");
    expect(f.address).toHaveLength(120);
    expect(f.email).toBe("");
  });
});

describe("fill script (browser)", () => {
  function run(hash: string) {
    type El = {
      value?: string;
      maxLength?: number;
      hidden?: boolean;
      textContent?: string;
      onclick?: () => void;
      focus?: () => void;
    };
    const els: Record<string, El> = {};
    for (const f of COD_FIELDS)
      els[`f-${f.key}`] = { value: "", maxLength: f.max, focus: vi.fn() };
    for (const id of [
      "from-chat",
      "s-name",
      "s-phone",
      "s-address",
      "s-email",
      "edit",
    ])
      els[id] = { hidden: true, textContent: "" };
    els.fields = { hidden: false };
    const online = {
      href: "https://app.example.test/ai/demo.myshopify.com/buy?v=x&q=1&pay=online",
    };
    const replaceState = vi.fn();
    new Function("location", "document", "history", FILL_JS)(
      {
        hash,
        pathname: "/ai/demo.myshopify.com/buy",
        search: "?v=x&q=1&pay=cod",
      },
      {
        getElementById: (id: string) =>
          id === "pay-online" ? online : (els[id] ?? null),
      },
      { replaceState },
    );
    return { els, replaceState, online };
  }

  it("fills the fields from the part after # and removes it from the address bar", () => {
    const { els, replaceState } = run(
      "#name=Asha+Verma&mobile=9876543210&address=12%20MG%20Road&city=Pune&state=MH&pincode=411005&email=a%40b.in",
    );
    expect(els["f-name"].value).toBe("Asha Verma");
    expect(els["f-phone"].value).toBe("9876543210");
    expect(els["f-pin"].value).toBe("411005");
    expect(els["f-email"].value).toBe("a@b.in");
    expect(replaceState).toHaveBeenCalledWith(
      null,
      "",
      "/ai/demo.myshopify.com/buy?v=x&q=1&pay=cod",
    );
  });

  it("passes the details on to the pay-online link, so the checkout is filled in too", () => {
    const { online } = run("#name=Asha%20Verma&pin=411005");
    expect(online.href).toBe(
      "https://app.example.test/ai/demo.myshopify.com/buy?v=x&q=1&pay=online#name=Asha%20Verma&pin=411005",
    );
  });

  it("cuts long values and drops control characters", () => {
    const { els } = run(`#name=A%0AB&address=${"a".repeat(300)}`);
    expect(els["f-name"].value).toBe("A B");
    expect(els["f-address"].value).toHaveLength(120);
  });

  it("does nothing without details", () => {
    const { els, replaceState } = run("");
    expect(els["f-name"].value).toBe("");
    expect(els.fields.hidden).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("shows only a short summary when the chat gave every detail, and the fields again on Change details", () => {
    const { els } = run(
      "#name=Asha%20Verma&phone=9876543210&address=12%20MG%20Road&city=Pune&state=Maharashtra&pin=411005&email=asha%40example.com",
    );
    expect(els.fields.hidden).toBe(true);
    expect(els["from-chat"].hidden).toBe(false);
    expect(els["s-name"].textContent).toBe("Asha Verma");
    expect(els["s-address"].textContent).toBe(
      "12 MG Road, Pune, Maharashtra 411005",
    );
    expect(els["s-email"].textContent).toBe("asha@example.com");
    els.edit.onclick?.();
    expect(els.fields.hidden).toBe(false);
    expect(els["from-chat"].hidden).toBe(true);
  });

  it("keeps the full form when only the email is missing", () => {
    const { els } = run(
      "#name=Asha%20Verma&phone=9876543210&address=12%20MG%20Road&city=Pune&state=Maharashtra&pin=411005",
    );
    expect(els.fields.hidden).toBe(false);
  });

  it("keeps the full form when a detail is missing", () => {
    const { els } = run("#name=Asha%20Verma&phone=9876543210&city=Pune");
    expect(els["f-name"].value).toBe("Asha Verma");
    expect(els.fields.hidden).toBe(false);
    expect(els["from-chat"].hidden).toBe(true);
  });

  it("ignores a ?utm_source= an assistant adds after the details", () => {
    const { els } = run("#name=Asha&pin=411005?utm_source=chatgpt.com");
    expect(els["f-pin"].value).toBe("411005");
  });
});

describe("code and done pages", () => {
  const base = {
    storeName: "Demo Store",
    itemName: "Cleanser (250 ml)",
    qty: 2,
    totalText: "₹90",
    breakdown: { subtotal_text: "₹50", shipping_text: "₹40", tax_text: null },
    sentTo: "+91 ******3210",
    testMode: false,
    checkoutId: "chk_abcdefghijklmnopqrstuvwx",
    actionUrl: ACTION,
  };

  it("asks for the code sent to the masked number, with SMS autofill and a resend button", () => {
    const html = codCodeHtml(base);
    expect(html).toContain("Cleanser (250 ml) × 2");
    expect(html).toContain("Total ₹90, to pay in cash on delivery");
    expect(html).toContain("Items ₹50 · Delivery ₹40");
    expect(html).toContain("Type the code sent to +91 ******3210");
    expect(html).toContain('autocomplete="one-time-code"');
    expect(html).toContain('name="step" value="confirm"');
    expect(html).toContain('name="step" value="resend"');
    expect(html).toContain(
      'name="checkout" value="chk_abcdefghijklmnopqrstuvwx"',
    );
    expect(html).not.toContain("Test store");
  });

  it("tells a test store where the code is", () => {
    expect(
      codCodeHtml({
        ...base,
        testMode: true,
        error: "That code is not right.",
      }),
    ).toContain("Test confirmation codes");
  });

  it("shows the order number when the order is placed", () => {
    const html = codDoneHtml({
      storeName: "Demo Store",
      storeUrl: "https://demo.myshopify.com",
      orderName: "#1001",
      totalText: "₹90",
    });
    expect(html).toContain("Order #1001");
    expect(html).toContain("Pay ₹90 in cash when it is delivered.");
  });
});

describe("steps (through the same tools as MCP)", () => {
  const merchant = { id: "m1" } as Parameters<typeof startCodOrder>[0];
  beforeEach(() => executeTool.mockReset());

  it("makes a cart, then a Cash on Delivery checkout with the buyer's details", async () => {
    executeTool
      .mockResolvedValueOnce({
        ok: true,
        data: { carts: [{ cart_id: "cart_1" }] },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          checkout_id: "chk_1",
          method: "cod",
          status: "AWAITING_CONFIRMATION",
        },
      });
    const r = await startCodOrder(
      merchant,
      "cmvariant00001",
      2,
      FIELDS,
      "1.2.3.4",
    );
    expect(r.ok).toBe(true);
    const [, cartArgs, ctx] = executeTool.mock.calls[0];
    expect(cartArgs).toEqual({
      lines: [{ variant_id: "cmvariant00001", quantity: 2 }],
    });
    expect(ctx).toMatchObject({
      surface: "own_mcp",
      channel: "LINK",
      merchantId: "m1",
      ip: "1.2.3.4",
    });
    const [name, args] = executeTool.mock.calls[1];
    expect(name).toBe("create_checkout");
    expect(args).toEqual({
      cart_id: "cart_1",
      payment_method: "cod",
      buyer_confirmed: true,
      cod_details: {
        name: "Asha Verma",
        phone: "9876543210",
        address: "12 MG Road",
        city: "Pune",
        state: "Maharashtra",
        pincode: "411005",
        email: "asha@example.com",
      },
    });
  });

  it("passes the store's own message on (for example a wrong pincode)", async () => {
    executeTool
      .mockResolvedValueOnce({
        ok: true,
        data: { carts: [{ cart_id: "cart_1" }] },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "INVALID", message: "Please give the 6-digit pincode." },
      });
    expect(await startCodOrder(merchant, "v", 1, FIELDS, "ip")).toEqual({
      ok: false,
      code: "INVALID",
      message: "Please give the 6-digit pincode.",
    });
  });

  it("confirms with the code, resends, or reads the state", async () => {
    executeTool.mockResolvedValue({
      ok: true,
      data: {
        checkout_id: "chk_1",
        method: "cod",
        status: "COMPLETED",
        order: { name: "#1001" },
      },
    });
    await codCheckoutStep(merchant, "chk_1", { code: "12 34 56" }, "ip");
    expect(executeTool.mock.calls[0].slice(0, 2)).toEqual([
      "confirm_checkout",
      { checkout_id: "chk_1", otp: "123456" },
    ]);
    await codCheckoutStep(merchant, "chk_1", { resend: true }, "ip");
    expect(executeTool.mock.calls[1][1]).toEqual({
      checkout_id: "chk_1",
      resend: true,
    });
    await codCheckoutStep(merchant, "chk_1", {}, "ip");
    expect(executeTool.mock.calls[2][1]).toEqual({ checkout_id: "chk_1" });
  });

  it("refuses checkouts that are not Cash on Delivery", async () => {
    executeTool.mockResolvedValue({
      ok: true,
      data: { checkout_id: "chk_1", method: "online", status: "OPEN" },
    });
    expect((await codCheckoutStep(merchant, "chk_1", {}, "ip")).ok).toBe(false);
  });

  it("accepts only our checkout ids", () => {
    expect(isCheckoutId("chk_abcdefghijklmnopqrstuvwx")).toBe(true);
    expect(isCheckoutId("chk_<x>")).toBe(false);
    expect(isCheckoutId(null)).toBe(false);
  });
});

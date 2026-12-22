import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { paymentStatusOf, reduceOrderPayload } from "../app/modules/commerce/orders.server";
import { hashIdentifier } from "../app/modules/security/crypto.server";
import { normalizeTopic, receiveWebhook, storedPayload, type IntakeDeps } from "../app/modules/shopify/webhooks.server";

const orderPayload = {
  id: 5123456789012,
  name: "#1023",
  email: "Buyer@Example.com",
  phone: "+91 98765 43210",
  financial_status: "partially_refunded",
  fulfillment_status: null,
  total_price: "2500.00",
  current_total_price: "2000.00",
  currency: "INR",
  cancelled_at: null,
  processed_at: "2026-12-20T10:00:00+05:30",
  updated_at: "2026-12-20T11:00:00+05:30",
  payment_gateway_names: ["Cash on Delivery (COD)"],
  note_attributes: [
    { name: "_miracle_checkout", value: "chk_abc" },
    { name: "gift", value: "yes" },
  ],
  refunds: [
    {
      transactions: [
        { kind: "refund", status: "success", amount: "500.00" },
        { kind: "refund", status: "failure", amount: "99.00" },
      ],
    },
  ],
  customer: { first_name: "Asha", last_name: "Verma", email: "buyer@example.com" },
  shipping_address: { name: "Asha Verma", address1: "12 MG Road", city: "Ludhiana", zip: "141001", phone: "9876543210" },
  line_items: [{ title: "Running Shoe", quantity: 1 }],
};

const PERSONAL = ["Asha", "Verma", "MG Road", "Ludhiana", "141001", "9876543210", "example.com", "Running Shoe"];

describe("order payloads", () => {
  it("keep status and totals, hash contact details and drop everything else", async () => {
    const r = await reduceOrderPayload(orderPayload);
    expect(r).toMatchObject({
      id: 5123456789012,
      name: "#1023",
      financial_status: "partially_refunded",
      total_price: "2000.00",
      currency: "INR",
      gateway: "Cash on Delivery (COD)",
      refunded: "500.00",
      checkout_ref: "chk_abc",
      cart_ref: null,
    });
    expect(r.phone_hash).toBe(await hashIdentifier("919876543210"));
    expect(r.email_hash).toBe(await hashIdentifier("buyer@example.com"));
    const text = JSON.stringify(r);
    for (const value of PERSONAL) expect(text).not.toContain(value);
  });

  it.each([
    ["paid", false, "PAID"],
    ["authorized", false, "AUTHORIZED"],
    ["Partially Refunded", false, "PARTIALLY_REFUNDED"],
    ["pending", true, "COD_PENDING"],
    ["pending", false, "PENDING"],
    [null, false, "PENDING"],
  ] as const)("payment status %s (COD %s) → %s", (financial, cod, status) => {
    expect(paymentStatusOf(financial, cod)).toBe(status);
  });
});

describe("storedPayload", () => {
  it("cuts orders, refunds and subscriptions down; stores nothing for customer data", async () => {
    expect(JSON.stringify(await storedPayload("ORDERS_CREATE", orderPayload))).not.toContain("Ludhiana");
    expect(await storedPayload("REFUNDS_CREATE", { order_id: 7, note: "damaged", transactions: [{ amount: "5" }] })).toEqual({ order_id: 7 });
    expect(
      await storedPayload("APP_SUBSCRIPTIONS_UPDATE", {
        app_subscription: { admin_graphql_api_id: "gid://shopify/AppSubscription/1", name: "Growth", status: "ACTIVE", price: "29.00", currency: "USD", created_at: "2026-12-01", extra: "x" },
      }),
    ).toEqual({
      app_subscription: { admin_graphql_api_id: "gid://shopify/AppSubscription/1", name: "Growth", status: "ACTIVE", price: "29.00", currency: "USD", created_at: "2026-12-01" },
    });
    expect(await storedPayload("CUSTOMERS_REDACT", { customer: { email: "a@b.com" } })).toBeNull();
    expect(await storedPayload("APP_UNINSTALLED", { id: 1 })).toBeNull();
    const product = { id: 1, title: "Shoe" };
    expect(await storedPayload("PRODUCTS_UPDATE", product)).toBe(product);
  });

  it("normalises topic names", () => {
    expect(normalizeTopic("products/update")).toBe("PRODUCTS_UPDATE");
    expect(normalizeTopic("app_subscriptions/update")).toBe("APP_SUBSCRIPTIONS_UPDATE");
    expect(normalizeTopic("ORDERS_CREATE")).toBe("ORDERS_CREATE");
  });
});

/** In-memory stand-in for the webhook_events table and the job queue. */
function fakeDeps(over: Partial<IntakeDeps> = {}) {
  const events = new Map<string, { id: string; status: string; payload: unknown; merchantId: string | null }>();
  const calls = { enqueued: [] as string[], handled: [] as string[], marked: [] as [string, string][] };
  const deps: IntakeDeps = {
    findMerchantId: async (shop) => (shop === "known.myshopify.com" ? "m1" : null),
    async createEvent(data) {
      if (events.has(data.webhookId)) return null; // unique webhook id
      const row = { id: `evt_${events.size + 1}`, status: "RECEIVED", payload: data.payload, merchantId: data.merchantId };
      events.set(data.webhookId, row);
      return { id: row.id };
    },
    findEvent: async (webhookId) => events.get(webhookId) ?? null,
    async markEvent(id, status) {
      calls.marked.push([id, status]);
      for (const e of events.values()) if (e.id === id) e.status = status;
    },
    enqueue: async (id) => void calls.enqueued.push(id),
    handleNow: async (topic) => void calls.handled.push(topic),
    ...over,
  };
  return { deps, events, calls };
}

describe("receiveWebhook", () => {
  it("queues a webhook once and ignores Shopify's retry of the same id", async () => {
    const { deps, calls } = fakeDeps();
    const webhook = { shop: "known.myshopify.com", topic: "products/update", webhookId: "w1", payload: { id: 1 } };
    expect(await receiveWebhook(webhook, deps)).toBe("queued");
    expect(await receiveWebhook(webhook, deps)).toBe("duplicate");
    expect(calls.enqueued).toEqual(["evt_1"]);
  });

  it("handles customer-data requests at once and does not store their payload", async () => {
    const { deps, events, calls } = fakeDeps();
    const webhook = { shop: "known.myshopify.com", topic: "customers/redact", webhookId: "w2", payload: { customer: { email: "a@b.com" } } };
    expect(await receiveWebhook(webhook, deps)).toBe("handled");
    expect(calls.handled).toEqual(["CUSTOMERS_REDACT"]);
    expect(calls.enqueued).toEqual([]);
    expect(events.get("w2")!.payload).toBe(Prisma.DbNull);
    expect(calls.marked).toEqual([["evt_1", "PROCESSED"]]);
  });

  it("marks a failed customer-data request, answers with an error, and handles Shopify's retry", async () => {
    let fail = true;
    const { deps, calls } = fakeDeps({
      handleNow: async () => {
        if (fail) throw new Error("database down");
      },
    });
    const webhook = { shop: "known.myshopify.com", topic: "customers/data_request", webhookId: "w3", payload: {} };
    await expect(receiveWebhook(webhook, deps)).rejects.toThrow("database down");
    expect(calls.marked).toEqual([["evt_1", "FAILED"]]);
    fail = false;
    expect(await receiveWebhook(webhook, deps)).toBe("handled");
    expect(calls.marked.at(-1)).toEqual(["evt_1", "PROCESSED"]);
    expect(await receiveWebhook(webhook, deps)).toBe("duplicate");
  });

  it("stores the reduced order and keeps webhooks from unknown shops for the job to skip", async () => {
    const { deps, events } = fakeDeps();
    await receiveWebhook({ shop: "known.myshopify.com", topic: "orders/create", webhookId: "w4", payload: orderPayload }, deps);
    const stored = JSON.stringify(events.get("w4")!.payload);
    for (const value of PERSONAL) expect(stored).not.toContain(value);
    expect(await receiveWebhook({ shop: "gone.myshopify.com", topic: "products/delete", webhookId: "w5", payload: { id: 9 } }, deps)).toBe("queued");
    expect(events.get("w5")!.merchantId).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";

// No database in unit tests: the paged reader and the error checks do not touch it.
vi.mock("../app/db.server", () => ({
  systemDb: {},
  forMerchant: () => {
    throw new Error("no database in unit tests");
  },
  default: {},
}));

const { adminQueryWithRetry, isBulkAccessDenied, isThrottled, pagedProducts, PAGED_PRODUCTS_QUERY } = await import(
  "../app/modules/catalog/sync.server"
);
const { adminQuery, ShopifyApiError } = await import("../app/modules/shopify/admin.server");

/** Like the GraphqlQueryError the Shopify library throws from admin.graphql() (errors under body.errors). */
function libraryError(graphQLErrors: unknown[]) {
  return Object.assign(new Error("GraphQL Client: An error occurred while fetching from the API."), {
    body: {
      errors: {
        networkStatusCode: 200,
        message: "GraphQL Client: An error occurred while fetching from the API. Review 'graphQLErrors' for details.",
        graphQLErrors,
      },
    },
  });
}

// What Shopify answered on the dev store (2026-12-21) when bulk queries were not enabled for the app.
const bulkDenied = () =>
  libraryError([
    {
      message:
        "Access denied for bulkOperationRunQuery field. Required access: see https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries#enabling-access-to-bulk-operations.",
      locations: [{ line: 3, column: 5 }],
      extensions: { code: "ACCESS_DENIED", documentation: "https://shopify.dev/api/usage/access-scopes" },
    },
  ]);
const throttled = () => libraryError([{ message: "Throttled", extensions: { code: "THROTTLED" } }]);
const ordersDenied = () =>
  libraryError([{ message: "Access denied for orders field.", extensions: { code: "ACCESS_DENIED" } }]);

/** The error adminQuery() throws for one library error. */
async function wrapped(err: Error) {
  try {
    await adminQuery(fakeAdmin([err]).admin, "q");
  } catch (e) {
    return e;
  }
  throw new Error("adminQuery did not throw");
}

/** Fake Admin client: answers each call with the next scripted result (an Error is thrown like the library does). */
function fakeAdmin(script: unknown[]) {
  const calls: { query: string; variables?: Record<string, unknown> }[] = [];
  const admin = {
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
      calls.push({ query, variables: options?.variables });
      const next = script.shift();
      if (next instanceof Error) throw next;
      return { json: async () => ({ data: next }) };
    },
  };
  return { admin, calls };
}

const variant = (n: number) => ({ id: `gid://shopify/ProductVariant/${n}`, title: `V${n}`, price: "10.00" });
const product = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `gid://shopify/Product/${n}`,
  handle: `p${n}`,
  title: `Product ${n}`,
  status: "ACTIVE",
  variants: { pageInfo: { hasNextPage: false }, nodes: [variant(n * 10)] },
  media: { nodes: [{ id: `gid://shopify/MediaImage/${n}`, image: { url: "https://cdn.example/a.jpg" } }, {}] },
  metafields: { pageInfo: { hasNextPage: false }, nodes: [] },
  ...extra,
});

describe("bulk access errors", () => {
  it("recognises Shopify's 'bulk queries not enabled' answer", async () => {
    const err = await wrapped(bulkDenied());
    expect(err).toBeInstanceOf(ShopifyApiError);
    expect(isBulkAccessDenied(err)).toBe(true);
    expect(isThrottled(err)).toBe(false);
  });
  it("does not treat other errors as bulk access errors", async () => {
    expect(isBulkAccessDenied(await wrapped(throttled()))).toBe(false);
    expect(isBulkAccessDenied(await wrapped(ordersDenied()))).toBe(false);
    expect(isBulkAccessDenied(new Error("ACCESS_DENIED bulkOperationRunQuery"))).toBe(false); // not from Shopify
    expect(isThrottled(await wrapped(throttled()))).toBe(true);
  });
});

describe("adminQueryWithRetry", () => {
  it("waits and tries again while Shopify is throttling", async () => {
    const { admin, calls } = fakeAdmin([throttled(), throttled(), { ok: 1 }]);
    const sleeps: number[] = [];
    const data = await adminQueryWithRetry(admin, "query { shop { id } }", undefined, async (ms) => {
      sleeps.push(ms);
    });
    expect(data).toEqual({ ok: 1 });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });
  it("gives up after 8 throttled answers and does not retry other errors", async () => {
    const many = fakeAdmin(Array.from({ length: 10 }, throttled));
    await expect(adminQueryWithRetry(many.admin, "q", undefined, async () => {})).rejects.toThrow(/THROTTLED/);
    expect(many.calls).toHaveLength(8);

    const denied = fakeAdmin([bulkDenied(), { ok: 1 }]);
    await expect(adminQueryWithRetry(denied.admin, "q", undefined, async () => {})).rejects.toThrow(/ACCESS_DENIED/);
    expect(denied.calls).toHaveLength(1);
  });
});

describe("pagedProducts", () => {
  it("reads every page with the cursor and splits each product", async () => {
    const { admin, calls } = fakeAdmin([
      { products: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [product(1), product(2)] } },
      {
        products: {
          pageInfo: { hasNextPage: false, endCursor: "c2" },
          nodes: [product(3, { variants: { pageInfo: { hasNextPage: true }, nodes: [variant(30)] } })],
        },
      },
    ]);
    const out = [];
    for await (const p of pagedProducts(admin)) out.push(p);

    expect(calls.map((c) => c.variables)).toEqual([{ after: null }, { after: "c1" }]);
    expect(calls[0].query).toBe(PAGED_PRODUCTS_QUERY);
    expect(out.map((p) => p.product.id)).toEqual([
      "gid://shopify/Product/1",
      "gid://shopify/Product/2",
      "gid://shopify/Product/3",
    ]);
    // Connections are taken off the product; empty media entries (not MediaImage) are dropped.
    expect(out[0].product).not.toHaveProperty("variants");
    expect(out[0].variants).toEqual([variant(10)]);
    expect(out[0].media).toHaveLength(1);
    expect(out.map((p) => p.complete)).toEqual([true, true, false]); // product 3 has more variants
  });
  it("marks a product with more metafields than one page as incomplete", async () => {
    const { admin } = fakeAdmin([
      {
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [product(1, { metafields: { pageInfo: { hasNextPage: true }, nodes: [] } })],
        },
      },
    ]);
    const out = [];
    for await (const p of pagedProducts(admin)) out.push(p);
    expect(out[0].complete).toBe(false);
  });
  it("stops with an error when Shopify returns no products page", async () => {
    const { admin } = fakeAdmin([{ products: null }]);
    const read = async () => {
      for await (const _ of pagedProducts(admin)) {
        // nothing
      }
    };
    await expect(read()).rejects.toThrow("no products page");
  });
  it("asks for at most 5 products of up to 30 variants per page (query cost limit)", () => {
    expect(PAGED_PRODUCTS_QUERY).toContain("products(first: 5, after: $after)");
    expect(PAGED_PRODUCTS_QUERY).toContain("variants(first: 30)");
    expect(PAGED_PRODUCTS_QUERY).toContain("metafields(first: 20)");
  });
});

// Small helpers around the Admin GraphQL client from @shopify/shopify-app-react-router.

/** The part of AdminApiContext we use. Also easy to fake in tests. */
export interface AdminGraphql {
  graphql(query: string, options?: { variables?: Record<string, unknown> }): Promise<{ json(): Promise<any> }>;
}

export class ShopifyApiError extends Error {
  constructor(
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export async function adminQuery<T = any>(
  admin: AdminGraphql,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  let body: any;
  try {
    const res = await admin.graphql(query, variables ? { variables } : undefined);
    body = await res.json();
  } catch (err: any) {
    // The library throws GraphqlQueryError (with .body) on GraphQL errors and Response on HTTP errors.
    const detail = err?.body?.errors ?? err?.message ?? err;
    throw new ShopifyApiError(`Shopify Admin API call failed: ${stringify(detail)}`, detail);
  }
  if (body?.errors?.length) {
    throw new ShopifyApiError(`Shopify Admin API returned errors: ${stringify(body.errors)}`, body.errors);
  }
  return body.data as T;
}

/** Throws when a mutation payload has userErrors. */
export function assertNoUserErrors(what: string, userErrors?: { message: string }[] | null) {
  if (userErrors?.length) {
    throw new ShopifyApiError(`${what}: ${userErrors.map((e) => e.message).join("; ")}`, userErrors);
  }
}

function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v).slice(0, 500);
  } catch {
    return String(v);
  }
}

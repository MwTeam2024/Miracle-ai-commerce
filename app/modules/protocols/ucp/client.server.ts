import { appUrl, env } from "../../../env.server";

// UCP (Universal Commerce Protocol) CLIENT. Every Shopify store already serves UCP itself
// (/.well-known/ucp and the MCP endpoint /api/ucp/mcp), so we do not re-implement UCP for stores.
// We use it to (1) check that a merchant's store speaks UCP (connector status) and (2) let our agents
// read a store through UCP where needed. Each call carries our agent profile URL in
// arguments.meta["ucp-agent"].profile (shopify.dev/docs/agents/profiles). A placeholder profile fails with
// profile_unreachable (tested 2026-12-18), so the profile must be served at a public URL.

export const UCP_VERSION = "2026-08-25";
const TIMEOUT_MS = 10000;

/** The agent profile we host at <app>/ucp/agent-profile.json. Declares what our agent can do. */
export function agentProfile() {
  const v = UCP_VERSION;
  return {
    ucp: {
      version: v,
      services: {
        "dev.ucp.shopping": [
          {
            version: v,
            spec: `https://ucp.dev/${v}/specification/overview/`,
            transport: "mcp",
            schema: `https://ucp.dev/${v}/services/shopping/mcp.openrpc.json`,
          },
        ],
      },
      capabilities: {
        "dev.ucp.shopping.catalog.search": [{ version: v }],
        "dev.ucp.shopping.catalog.lookup": [{ version: v }],
        "dev.ucp.shopping.cart": [{ version: v }],
        "dev.ucp.shopping.checkout": [{ version: v }],
        "dev.ucp.shopping.fulfillment": [{ version: v, extends: ["dev.ucp.shopping.checkout", "dev.ucp.shopping.cart"] }],
        "dev.ucp.shopping.discount": [{ version: v, extends: ["dev.ucp.shopping.checkout", "dev.ucp.shopping.cart"] }],
        "dev.ucp.shopping.buyer_consent": [{ version: v, extends: "dev.ucp.shopping.checkout" }],
      },
      payment_handlers: {},
    },
  };
}

export function agentProfileUrl(): string {
  return env().UCP_AGENT_PROFILE_URL || `${appUrl()}/ucp/agent-profile.json`;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, redirect: "follow" });
  } finally {
    clearTimeout(timer);
  }
}

export type UcpDiscovery = {
  served: boolean;
  status: number | null;
  version: string | null;
  mcpEndpoint: string | null;
  /** Cart and checkout permalinks (https://<store>/buy), when the store lists dev.ucp.shopping.permalink. */
  permalinkEndpoint: string | null;
  error?: string;
};

/** GET https://<domain>/.well-known/ucp — the store's business profile. */
export async function discoverUcp(domain: string, timeoutMs = TIMEOUT_MS): Promise<UcpDiscovery> {
  const none = { served: false, version: null, mcpEndpoint: null, permalinkEndpoint: null };
  try {
    const res = await fetchWithTimeout(`https://${domain}/.well-known/ucp`, { headers: { Accept: "application/json" } }, timeoutMs);
    if (!res.ok) return { ...none, status: res.status };
    const body: any = await res.json().catch(() => null);
    const services: any[] = body?.ucp?.services?.["dev.ucp.shopping"] ?? [];
    const mcp = services.find((s) => s?.transport === "mcp");
    const permalink = (body?.ucp?.capabilities?.["dev.ucp.shopping.permalink"] ?? [])[0]?.config?.endpoint;
    return {
      served: Boolean(body?.ucp),
      status: res.status,
      version: body?.ucp?.version ?? null,
      mcpEndpoint: mcp?.endpoint ?? `https://${domain}/api/ucp/mcp`,
      permalinkEndpoint: typeof permalink === "string" ? permalink : null,
    };
  } catch (err: any) {
    return { ...none, status: null, error: err?.name === "AbortError" ? "timeout" : String(err?.message ?? err) };
  }
}

let rpcId = 0;

async function rpc(endpoint: string, method: string, params: Record<string, unknown>) {
  const res = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  // Some servers answer with one SSE event; take its data line.
  const payload = text.startsWith("event:") || text.startsWith("data:") ? text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}" : text;
  const body = JSON.parse(payload);
  if (body.error) throw new Error(`UCP ${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

export async function ucpListTools(endpoint: string) {
  const r = await rpc(endpoint, "tools/list", { meta: { "ucp-agent": { profile: agentProfileUrl() } } });
  return ((r?.tools ?? []) as { name: string }[]).map((t) => t.name);
}

export async function ucpCallTool(endpoint: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(endpoint, "tools/call", { name, arguments: { meta: { "ucp-agent": { profile: agentProfileUrl() } }, ...args } });
  if (r?.isError) throw new Error(`UCP ${name}: ${JSON.stringify(r.content ?? r.structuredContent).slice(0, 300)}`);
  return r?.structuredContent ?? r;
}

/** Catalog search on one store through its UCP server (same shape as Shopify's Storefront Catalog MCP). */
export async function ucpSearch(domain: string, query: string, country?: string) {
  const d = await discoverUcp(domain);
  if (!d.served || !d.mcpEndpoint) throw new Error(`The store ${domain} does not serve UCP`);
  return ucpCallTool(d.mcpEndpoint, "search_catalog", {
    catalog: { query, ...(country ? { context: { address_country: country } } : {}) },
  });
}

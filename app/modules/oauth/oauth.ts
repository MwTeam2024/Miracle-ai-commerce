import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// OAuth 2.1 for AI apps that use our MCP server (ChatGPT, Claude, Gemini, any MCP client).
// Pure functions: no database, so they are unit-tested (tests/oauth.test.ts). See docs/07-customers-oauth.md.
//
//   Authorization server metadata  /.well-known/oauth-authorization-server (RFC 8414), also at openid-configuration
//   Protected resource metadata    /.well-known/oauth-protected-resource[/<mcp path>] (RFC 9728)
//   Client registration            /oauth/register (RFC 7591) or a client ID metadata document (CIMD: client_id = https URL)
//   Authorization code + PKCE S256 /oauth/authorize -> the store's own customer login -> code -> /oauth/token
//   Revocation                     /oauth/revoke (RFC 7009)
//
// Only public clients: no client secrets, PKCE is required. Tokens are random strings; only hashes are stored.

// ---------------------------------------------------------------- scopes

export const SCOPES = {
  "stores:discover": "Find stores",
  "products:read": "See products, prices and stock",
  "customer:authenticate": "Know who you are at this store (name and email)",
  "cart:read": "See your cart",
  "cart:write": "Add and change items in your cart",
  "checkout:create": "Start checkout and place Cash on Delivery orders you confirm",
  "orders:read": "See the status of your orders from this store",
} as const;

export type Scope = keyof typeof SCOPES;
export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];

/** Granted when the app asks for no scope. orders:read only when asked for (it is more than shopping needs). */
/** client_id of store connections made on our own site (POST /api/commerce/stores/<slug>/connect), not an AI app. */
export const WEB_CLIENT_ID = "miracle-web";

export const DEFAULT_SCOPES: Scope[] = ["stores:discover", "products:read", "customer:authenticate", "cart:read", "cart:write", "checkout:create"];

export const isScope = (s: string): s is Scope => Object.prototype.hasOwnProperty.call(SCOPES, s);

/** Requested scopes we know (unknown ones are dropped, as RFC 6749 allows); empty request = defaults. */
export function grantedScopes(requested: string | null | undefined): Scope[] {
  const asked = String(requested ?? "")
    .split(/\s+/)
    .filter(Boolean);
  if (!asked.length) return [...DEFAULT_SCOPES];
  const known = [...new Set(asked.filter(isScope))];
  return known.length ? known : [...DEFAULT_SCOPES];
}

/** A refresh may ask for fewer scopes, never more. */
export function narrowScopes(current: string[], requested: string | null | undefined): string[] | null {
  const asked = String(requested ?? "").split(/\s+/).filter(Boolean);
  if (!asked.length) return current;
  return asked.every((s) => current.includes(s)) ? [...new Set(asked)] : null;
}

// ---------------------------------------------------------------- lifetimes

export const TTL = {
  codeSec: 5 * 60,
  accessSec: 60 * 60,
  refreshSec: 30 * 24 * 3600,
  loginRequestSec: 15 * 60,
  oauthSessionSec: 30 * 24 * 3600, // buyer session behind an AI app's grant (as long as its refresh token)
  webSessionSec: 7 * 24 * 3600,
  clientMetadataSec: 24 * 3600, // CIMD documents are fetched again after this
};

// ---------------------------------------------------------------- random values and hashes

export const randomToken = (prefix: string, bytes = 32) => `${prefix}_${randomBytes(bytes).toString("base64url")}`;

/** Hash for stored tokens and codes (they are long random values, so a plain SHA-256 is enough). Case-sensitive. */
export const tokenHash = (value: string) => createHash("sha256").update(value, "utf8").digest("base64url");

export const s256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

/** PKCE (RFC 7636): verifier 43-128 characters of [A-Za-z0-9-._~], compared in constant time. */
export function pkceMatches(verifier: string | null | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(s256(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const validChallenge = (c: string | null | undefined): c is string => Boolean(c && /^[A-Za-z0-9\-_]{43}$/.test(c));

// ---------------------------------------------------------------- MCP resources

// Every MCP URL is its own resource (RFC 8707 / RFC 9728). "/secure" variants answer 401 without a token, for apps
// that only start a login when the server asks (the plain URLs let anyone search and ask for a login only for carts).
// A token for "/mcp" also works on "/mcp/secure" (same family), never on another store's URL.

const MCP_PATH = /^\/mcp(?:\/store\/([a-z0-9][a-z0-9.-]{1,253}))?(\/secure)?$/;

export type McpResource = { resource: string; family: string; shop: string | null; secure: boolean };

/** Our MCP resource for a URL, or null when the URL is not one of our MCP endpoints on this origin. */
export function mcpResource(raw: string | null | undefined, origin: string): McpResource | null {
  let u: URL;
  try {
    u = new URL(String(raw ?? ""));
  } catch {
    return null;
  }
  if (u.origin !== origin || u.search || u.hash || u.username || u.password) return null;
  const path = u.pathname.replace(/\/+$/, "").toLowerCase();
  const m = MCP_PATH.exec(path);
  if (!m) return null;
  const family = `${origin}/mcp${m[1] ? `/store/${m[1]}` : ""}`;
  return { resource: `${origin}${path}`, family, shop: m[1] ?? null, secure: Boolean(m[2]) };
}

/** The resource a request to an MCP endpoint is for (the path the client used, on our public origin). */
export function resourceForRequest(requestUrl: string, origin: string): McpResource | null {
  const u = new URL(requestUrl);
  return mcpResource(`${origin}${u.pathname}`, origin);
}

/** RFC 9728 well-known URL for a resource: the resource's path goes after the well-known part. */
export function protectedResourceMetadataUrl(r: McpResource, origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource${new URL(r.resource).pathname}`;
}

export const sameFamily = (tokenResource: string, r: McpResource, origin: string) => mcpResource(tokenResource, origin)?.family === r.family;

// ---------------------------------------------------------------- redirect URIs

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Redirect URIs we accept at registration: https; http only to this computer (desktop apps, RFC 8252 7.3);
 * or an app's own scheme with a dot in it (RFC 8252 7.1, e.g. com.example.app:/callback). No fragments.
 */
export function redirectUriProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 500) return "must be a string of at most 500 characters";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "is not a URL";
  }
  if (u.hash || raw.includes("#")) return "must not have a fragment";
  if (u.username || u.password) return "must not contain a user name or password";
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return null;
  if (scheme === "http") return LOOPBACK.has(u.hostname.toLowerCase()) ? null : "http is allowed only for localhost";
  if (["javascript", "data", "file", "blob", "vbscript", "about", "ftp", "ws", "wss"].includes(scheme)) return "uses a scheme that is not allowed";
  return scheme.includes(".") ? null : "custom schemes need a reverse domain name (like com.example.app)";
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 7.3). */
export function redirectUriMatches(registered: string[], given: string | null | undefined): boolean {
  if (!given) return false;
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== "http:" || !LOOPBACK.has(g.hostname.toLowerCase())) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === "http:" && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
    } catch {
      return false;
    }
  });
}

/** Authorization response: code or error plus state and iss (RFC 9207), on the client's redirect URI. */
export function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") u.searchParams.set(k, v);
  return u.toString();
}

// ---------------------------------------------------------------- clients

export type Platform = "CHATGPT" | "CLAUDE" | "GEMINI" | "OTHER";

const PLATFORM_HOSTS: [RegExp, Platform][] = [
  [/(^|\.)(chatgpt\.com|openai\.com)$/, "CHATGPT"],
  [/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/, "CLAUDE"],
  [/(^|\.)(gemini\.google\.com|google\.com|googleusercontent\.com)$/, "GEMINI"],
];

/** Which AI platform a client belongs to, from where it sends buyers back (or its metadata URL). */
export function platformOf(urls: string[]): Platform {
  for (const raw of urls) {
    let host = "";
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      continue;
    }
    for (const [re, p] of PLATFORM_HOSTS) if (re.test(host)) return p;
  }
  return "OTHER";
}

export const PLATFORM_NAMES: Record<Platform, string> = { CHATGPT: "ChatGPT", CLAUDE: "Claude", GEMINI: "Gemini", OTHER: "AI app" };

export type ClientInfo = { name: string; redirectUris: string[]; clientUri: string | null; logoUri: string | null };

const cleanName = (v: unknown, fallback: string) => {
  const s = typeof v === "string" ? v.replace(/[\p{Cc}<>]/gu, "").trim().slice(0, 80) : "";
  return s || fallback;
};

const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
};

export class ClientMetadataError extends Error {
  constructor(public error: "invalid_redirect_uri" | "invalid_client_metadata", message: string) {
    super(message);
  }
}

function checkRedirectUris(list: unknown): string[] {
  if (!Array.isArray(list) || !list.length) throw new ClientMetadataError("invalid_redirect_uri", "redirect_uris must list at least one URI");
  if (list.length > 10) throw new ClientMetadataError("invalid_redirect_uri", "at most 10 redirect_uris");
  for (const r of list) {
    const p = redirectUriProblem(r);
    if (p) throw new ClientMetadataError("invalid_redirect_uri", `redirect_uri ${String(r).slice(0, 100)} ${p}`);
  }
  return [...new Set(list as string[])];
}

function checkClientMethods(meta: Record<string, unknown>) {
  const grants = meta.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || !grants.includes("authorization_code"))) {
    throw new ClientMetadataError("invalid_client_metadata", "grant_types must include authorization_code");
  }
  const responses = meta.response_types;
  if (responses !== undefined && (!Array.isArray(responses) || !responses.includes("code"))) {
    throw new ClientMetadataError("invalid_client_metadata", "response_types must include code");
  }
}

/** Dynamic client registration (RFC 7591). Public clients only: we never issue a client secret. */
export function parseRegistration(body: unknown): ClientInfo {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ClientMetadataError("invalid_client_metadata", "send a JSON object");
  const meta = body as Record<string, unknown>;
  const redirectUris = checkRedirectUris(meta.redirect_uris);
  checkClientMethods(meta);
  const method = meta.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") {
    throw new ClientMetadataError("invalid_client_metadata", 'only public clients are supported: token_endpoint_auth_method must be "none" (PKCE is required)');
  }
  return { name: cleanName(meta.client_name, "AI app"), redirectUris, clientUri: httpsUrl(meta.client_uri), logoUri: httpsUrl(meta.logo_uri) };
}

/** A client ID that is a metadata document URL: https, with a path, nothing that could point elsewhere. */
export function isMetadataClientId(clientId: string): boolean {
  if (!clientId.startsWith("https://") || clientId.length > 500) return false;
  try {
    const u = new URL(clientId);
    return u.protocol === "https:" && u.pathname.length > 1 && !u.hash && !u.username && !u.password && !/\/\.\.?(\/|$)/.test(u.pathname) && u.href === clientId;
  } catch {
    return false;
  }
}

/**
 * Client ID metadata document (MCP 2025-11-25 and later): its client_id must be exactly the URL it came from.
 * We treat every such client as public (PKCE), whatever authentication methods it lists.
 */
export function parseMetadataDocument(clientId: string, doc: unknown): ClientInfo {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ClientMetadataError("invalid_client_metadata", "the client metadata document is not a JSON object");
  const meta = doc as Record<string, unknown>;
  if (meta.client_id !== clientId) throw new ClientMetadataError("invalid_client_metadata", "client_id in the document must equal its URL");
  const redirectUris = checkRedirectUris(meta.redirect_uris);
  checkClientMethods(meta);
  return { name: cleanName(meta.client_name, new URL(clientId).hostname), redirectUris, clientUri: httpsUrl(meta.client_uri), logoUri: httpsUrl(meta.logo_uri) };
}

// ---------------------------------------------------------------- metadata documents

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ALL_SCOPES,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${issuer}/stores`,
  };
}

export function protectedResourceMetadata(r: McpResource, issuer: string) {
  return {
    resource: r.resource,
    authorization_servers: [issuer],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: r.shop ? `Miracle AI Commerce: ${r.shop}` : "Miracle AI Commerce",
    resource_documentation: `${issuer}/stores`,
  };
}

const quoted = (v: string) => `"${v.replace(/["\\]/g, "")}"`;

/** WWW-Authenticate value for 401/403 answers and for tool results that ask the AI app to log the buyer in. */
export function wwwAuthenticate(metadataUrl: string, opts: { error?: "invalid_token" | "insufficient_scope" | "invalid_request"; description?: string; scope?: string[] } = {}) {
  const parts = [`resource_metadata=${quoted(metadataUrl)}`];
  if (opts.scope?.length) parts.push(`scope=${quoted(opts.scope.join(" "))}`);
  if (opts.error) parts.push(`error=${quoted(opts.error)}`);
  if (opts.description) parts.push(`error_description=${quoted(opts.description)}`);
  return `Bearer ${parts.join(", ")}`;
}

/** Bearer token from an Authorization header; null when there is none, "" when it is malformed. */
export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)\s*$/i.exec(header);
  return m ? m[1] : "";
}

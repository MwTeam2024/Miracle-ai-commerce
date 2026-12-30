import { existsSync } from "node:fs";
import { z } from "zod";

// `shopify app dev` passes SHOPIFY_API_KEY, SHOPIFY_API_SECRET, SHOPIFY_APP_URL and SCOPES.
// Our own settings (database, encryption keys, Redis, AI, SMS) come from .env. Values already set win.
if (existsSync(".env")) process.loadEnvFile(".env");

const bool = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0", ""])
    .optional()
    .transform((v) => (v === undefined || v === "" ? fallback : v === "true" || v === "1"));

/** An optional public origin such as https://mcp.example.com (no path). Empty: SHOPIFY_APP_URL. */
const origin = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v) return "";
    try {
      const u = new URL(v);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.pathname.replace(/\/+$/, "") === "" && !u.search && !u.hash) return u.origin;
    } catch {
      // reported below
    }
    ctx.addIssue({ code: "custom", message: "must be an origin such as https://mcp.example.com" });
    return z.NEVER;
  });

export const CUSTOMER_CALLBACK_PATH = "/api/commerce/customer/callback";

/**
 * The cookie domain our hosts share (their common parent, e.g. example.com for app.example.com and
 * auth.example.com), or null when they are one host (then the cookie stays on that host).
 * Throws when they cannot share a cookie (different domains, IP addresses).
 */
export function sharedCookieDomain(urls: string[]): string | null {
  const hosts = [...new Set(urls.filter(Boolean).map((u) => new URL(u).hostname.toLowerCase()))];
  if (hosts.length <= 1) return null;
  if (hosts.some((h) => !h.includes(".") || /^[\d.]+$/.test(h) || h.startsWith("["))) {
    throw new Error(`these addresses cannot share a login cookie: ${hosts.join(", ")}`);
  }
  const split = hosts.map((h) => h.split(".").reverse());
  const common: string[] = [];
  for (let i = 0; split.every((labels) => i < labels.length && labels[i] === split[0][i]); i++) common.push(split[0][i]);
  if (common.length < 2) throw new Error(`these addresses are not on one domain: ${hosts.join(", ")}`);
  return common.reverse().join(".");
}

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  SHOPIFY_APP_URL: z.string().optional(),

  // ---- Public addresses (docs/06-deploy.md "Domains"). Each one empty = SHOPIFY_APP_URL (one domain for all).
  // All of them must be on the same domain (subdomains are fine): the buyer's login cookie is shared between them.
  OAUTH_ISSUER: origin, // AI app login (OAuth server): /oauth/*, /.well-known/oauth-authorization-server
  MCP_SERVER_URL: origin, // MCP endpoints given to AI apps: /mcp, /mcp/store/<shop>
  API_BASE_URL: origin, // /api/commerce/* (stores, products, buyer session)
  // Where the store's Shopify customer login sends the buyer back. Empty: <OAUTH_ISSUER>/api/commerce/customer/callback.
  // Must also be in the Shopify config: [customer_authentication] redirect_uris.
  CUSTOMER_ACCOUNT_REDIRECT_URI: z
    .string()
    .optional()
    .refine((v) => !v || /^https?:\/\/[^/?#]+\/api\/commerce\/customer\/callback$/.test(v), {
      message: `must be https://<host>${CUSTOMER_CALLBACK_PATH}`,
    }),
  DATABASE_URL: z.string().startsWith("postgres"),
  // "1:<base64 32 bytes>,2:<base64 32 bytes>": the highest version encrypts, every listed version decrypts.
  APP_ENCRYPTION_KEYS: z.string().min(10),
  // Key for one-way hashes of buyer identifiers (phone numbers). Never rotate it: old hashes stop matching.
  APP_HASH_SECRET: z.string().min(32),
  // Empty: jobs run inside the web process and rate limits are per process (development, or JOBS_INLINE below).
  REDIS_URL: z.string().optional(),
  // Production without Redis (test hosting such as Render, docs/06-deploy.md): run jobs and schedules inside the
  // web process, like development. One instance only, no retries. Ignored when REDIS_URL is set.
  JOBS_INLINE: bool(false),

  // ---- AI (see docs/05-setup.md). ollama = local model (company default), openai = OpenAI API, none = rules only
  LLM_PROVIDER: z.enum(["ollama", "openai", "none"]).default("ollama"),
  // tools = the model calls the commerce tools itself; guided = the model only reads the message, code runs the steps.
  // auto: openai -> tools, ollama -> guided (small local models are not reliable at tool calling).
  AGENT_MODE: z.enum(["auto", "tools", "guided"]).default("auto"),
  OLLAMA_URL: z.string().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().default("miracle-e2b"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-5-mini"),
  OPENAI_BASE_URL: z.string().default("https://api.openai.com/v1"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),

  // ---- COD one-time codes. none = no SMS provider yet (COD needs the store's "test" mode, dev stores only)
  SMS_PROVIDER: z.enum(["none", "twilio", "msg91"]).default("none"),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_TEMPLATE_ID: z.string().optional(),

  // ---- Gateway REST API for our own trusted surfaces: "name:key,name2:key2" (keys at least 32 chars)
  GATEWAY_API_KEYS: z.string().optional(),

  // ---- UCP: URL of the agent profile we send to stores' UCP servers.
  // Empty: <SHOPIFY_APP_URL>/ucp/agent-profile.json (served by this app).
  UCP_AGENT_PROFILE_URL: z.string().optional(),

  // ---- Billing (Shopify Billing API). Plans come from the subscription_plans table (npm run plans:seed).
  BILLING_REQUIRED: bool(false), // true: AI surfaces only for merchants with an active plan
  BILLING_TEST: bool(true), // test charges (always true on development stores)

  // ---- Header with the client address, overwritten by the proxy in front of the app (Nginx: X-Real-IP).
  // Behind Cloudflare: cf-connecting-ip. Used for per-IP rate limits only.
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]+$/i)
    .default("x-real-ip")
    .transform((v) => v.toLowerCase()),

  // ---- Monitoring
  SENTRY_DSN: z.string().optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
}).superRefine((v, ctx) => {
  // Pages that log a buyer in and the login callback must see the same cookie.
  try {
    sharedCookieDomain([v.SHOPIFY_APP_URL ?? "", v.OAUTH_ISSUER, v.API_BASE_URL, v.CUSTOMER_ACCOUNT_REDIRECT_URI ?? ""]);
  } catch (err) {
    ctx.addIssue({ code: "custom", path: ["OAUTH_ISSUER"], message: `SHOPIFY_APP_URL, OAUTH_ISSUER, API_BASE_URL and CUSTOMER_ACCOUNT_REDIRECT_URI: ${(err as Error).message}` });
  }
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      // Our own checks explain themselves (host names only, never a secret value).
      const names = parsed.error.issues.map((i) => `${i.path.join(".")}${i.code === "custom" ? ` (${i.message})` : ""}`).join(", ");
      throw new Error(`Missing or invalid settings in .env: ${names}. See .env.example.`);
    }
    cached = parsed.data;
  }
  return cached;
}

/** Only for tests: forget the parsed settings so a test can change process.env. */
export function resetEnvForTests() {
  cached = undefined;
}

export function appUrl(): string {
  const url = env().SHOPIFY_APP_URL || process.env.SHOPIFY_APP_URL || "";
  return url.replace(/\/+$/, "");
}

// One app answers on every address; these say which address we give out for what (see the settings above).

/** Main site: merchant dashboard, store list and store pages (SHOPIFY_APP_URL). */
export const siteUrl = () => appUrl();
/** OAuth server for AI apps (issuer). */
export const authUrl = () => env().OAUTH_ISSUER || appUrl();
/** MCP endpoints. */
export const mcpUrl = () => env().MCP_SERVER_URL || appUrl();
/** Commerce API. */
export const apiUrl = () => env().API_BASE_URL || appUrl();
/** The buyer's way back from the store's Shopify login. */
export const customerRedirectUri = () => env().CUSTOMER_ACCOUNT_REDIRECT_URI || `${authUrl()}${CUSTOMER_CALLBACK_PATH}`;

/** Origin of a URL, or "" when it is empty or not a URL. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

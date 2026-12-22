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

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  SHOPIFY_APP_URL: z.string().optional(),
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
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      const names = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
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

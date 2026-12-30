import { z } from "zod";
import { systemDb } from "../../db.server";
import { isCommerceError } from "../commerce/errors";
import { MerchantUnavailable } from "../merchants/access.server";
import { log } from "../observability/log.server";
import { hitAll } from "../security/rate-limit.server";
import { ShopifyApiError } from "../shopify/admin.server";
import { StorefrontUnavailable } from "../shopify/storefront.server";
import { CATALOG_TOOLS } from "./catalog-tools.server";
import { COMMERCE_TOOLS } from "./commerce-tools.server";
import { STORE_TOOLS } from "./store-tools.server";
import type { ToolContext, ToolDef, ToolResult } from "./types";

// The only way any AI surface reaches commerce data:
//   validate input (zod) → rate limit → run (merchant scope is checked inside each tool) → log to agent_actions.
// The model never sees tokens or Admin API data; tool outputs are built field by field.

export const TOOLS: ToolDef[] = [...STORE_TOOLS, ...CATALOG_TOOLS, ...COMMERCE_TOOLS] as ToolDef[];
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function getTool(name: string): ToolDef | undefined {
  return BY_NAME.get(name);
}

/** JSON Schema of a tool's input (for MCP tools/list and LLM function definitions). */
export function inputJsonSchema(tool: ToolDef): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.input, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export function toolList(filter?: (t: ToolDef) => boolean) {
  return TOOLS.filter(filter ?? ((t) => !t.cardOnly)).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputJsonSchema(t),
    write: t.write,
    scope: t.scope,
    buyerOnly: Boolean(t.buyerOnly),
  }));
}

// ---------------------------------------------------------------- redaction for logs

const SECRET_KEYS = /^(otp|tap_token|phone|email|address|cod_details|name|pincode|city|state)$/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.test(k) ? (v === undefined || v === null || v === "" ? v : "[redacted]") : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") return value.slice(0, 300);
  return value;
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

// ---------------------------------------------------------------- execute

function limitsFor(tool: ToolDef, ctx: ToolContext) {
  const who = `${ctx.surface}:${ctx.ip ?? "unknown"}`;
  const limits = [{ key: `tool:${who}`, max: 120, windowSec: 60 }];
  if (tool.write) limits.push({ key: `tool-write:${who}`, max: 30, windowSec: 60 });
  if (tool.name === "create_checkout" || tool.name === "confirm_checkout" || tool.cardOnly) limits.push({ key: `tool-checkout:${who}`, max: 10, windowSec: 60 });
  if (ctx.merchantId) limits.push({ key: `tool-store:${ctx.merchantId}`, max: 2000, windowSec: 60 });
  return limits;
}

export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const started = Date.now();
  const tool = getTool(name);
  if (!tool) return { ok: false, error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` } };

  const parsed = tool.input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "input"}: ${i.message}`);
    await record(tool, ctx, rawArgs, null, "INVALID", "INVALID_INPUT", started);
    return { ok: false, error: { code: "INVALID_INPUT", message: "The request was not valid.", hint: issues.join("; ") } };
  }

  const limit = await hitAll(limitsFor(tool, ctx));
  if (!limit.ok) {
    await record(tool, ctx, parsed.data, null, "DENIED", "RATE_LIMIT", started);
    return { ok: false, error: { code: "RATE_LIMIT", message: "Too many requests. Please wait a moment.", hint: `retry after ${limit.retryAfterSec}s` } };
  }

  try {
    const output = jsonSafe(await tool.run(parsed.data, ctx));
    await recordSuccess(tool, ctx, parsed.data, output, started);
    return { ok: true, data: output };
  } catch (err) {
    if (isCommerceError(err)) {
      const status = err.code === "DENIED" || err.code === "AUTH_REQUIRED" ? "DENIED" : err.code === "INVALID" ? "INVALID" : "ERROR";
      await record(tool, ctx, parsed.data, err.details ? redact(err.details) : null, status, err.code, started);
      return { ok: false, error: { code: err.code, message: err.publicMessage, hint: err.hint, details: err.details ? jsonSafe(err.details) : undefined } };
    }
    if (err instanceof MerchantUnavailable) {
      await record(tool, ctx, parsed.data, null, "DENIED", err.code, started);
      return { ok: false, error: { code: "DENIED", message: err.message } };
    }
    if (err instanceof StorefrontUnavailable || err instanceof ShopifyApiError) {
      log.warn("tool: store API failed", { tool: name, error: err.message });
      await record(tool, ctx, parsed.data, null, "ERROR", "STORE_API", started);
      return { ok: false, error: { code: "UNAVAILABLE", message: "The store could not answer right now. Please try again." } };
    }
    log.error("tool failed", err, { tool: name, surface: ctx.surface });
    await record(tool, ctx, parsed.data, null, "ERROR", "INTERNAL", started);
    return { ok: false, error: { code: "INTERNAL", message: "Something went wrong. Please try again." } };
  }
}

/** Product impressions per store: which merchants' products a search showed (dashboard "AI impressions"). */
export function impressionsByStore(output: any): Map<string, number> {
  const list: any[] = output?.results ?? output?.recommendations ?? [];
  const counts = new Map<string, number>();
  for (const r of Array.isArray(list) ? list : []) {
    const id = r?.store?.id;
    if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** The merchant a single-store result belongs to (cart, checkout, product). */
function merchantOf(output: any): string | null {
  return output?.store?.id ?? output?.cart?.store?.id ?? output?.carts?.[0]?.store?.id ?? null;
}

async function recordSuccess(tool: ToolDef, ctx: ToolContext, input: unknown, output: any, started: number) {
  const summary = tool.summarize ? tool.summarize(output) : null;
  const perStore = impressionsByStore(output);
  if (!ctx.merchantId && perStore.size) {
    for (const [merchantId, impressions] of perStore) {
      await record(tool, { ...ctx, merchantId }, input, { ...summary, impressions }, "OK", null, started);
    }
    return;
  }
  const merchantId = ctx.merchantId ?? merchantOf(output);
  const impressions = ctx.merchantId ? perStore.get(ctx.merchantId) : undefined;
  await record(tool, { ...ctx, merchantId }, input, impressions !== undefined ? { ...summary, impressions } : summary, "OK", null, started);
}

async function record(
  tool: ToolDef,
  ctx: ToolContext,
  input: unknown,
  output: unknown,
  status: "OK" | "DENIED" | "INVALID" | "ERROR",
  errorCode: string | null,
  started: number,
) {
  try {
    await systemDb.agentAction.create({
      data: {
        merchantId: ctx.merchantId ?? null,
        conversationId: ctx.conversationId ?? null,
        platformKey: ctx.surface,
        toolName: tool.name,
        input: jsonSafe(redact(input)) ?? {},
        output: output == null ? undefined : jsonSafe(output),
        status,
        errorCode,
        durationMs: Date.now() - started,
      },
    });
  } catch (err) {
    log.warn("agent_actions insert failed", { tool: tool.name, error: String(err) });
  }
}

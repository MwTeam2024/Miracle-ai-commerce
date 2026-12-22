import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "../../env.server";

// Gateway REST API keys for our own trusted surfaces (for example a WhatsApp bot or a partner backend).
// GATEWAY_API_KEYS="name:key,name2:key2"; each key at least 32 characters. Sent as "Authorization: Bearer <key>".

type GatewayKey = { name: string; digest: Buffer };

let cache: { spec: string; keys: GatewayKey[] } | undefined;

const digest = (v: string) => createHash("sha256").update(v).digest();

export function parseGatewayKeys(spec: string | undefined): GatewayKey[] {
  if (!spec) return [];
  return spec
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf(":");
      const name = i > 0 ? pair.slice(0, i).trim() : "";
      const key = i > 0 ? pair.slice(i + 1).trim() : "";
      if (!/^[a-z0-9_-]{2,40}$/i.test(name) || key.length < 32) {
        throw new Error("GATEWAY_API_KEYS must look like name:key,name2:key2 with keys of at least 32 characters");
      }
      return { name, digest: digest(key) };
    });
}

function keys(): GatewayKey[] {
  const spec = env().GATEWAY_API_KEYS ?? "";
  if (cache?.spec !== spec) cache = { spec, keys: parseGatewayKeys(spec) };
  return cache.keys;
}

/** Name of the API client, or null. Compares digests in constant time against every key. */
export function gatewayClient(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const given = digest(m[1].trim());
  let found: string | null = null;
  for (const k of keys()) if (timingSafeEqual(given, k.digest)) found = k.name;
  return found;
}

export const unauthorized = () =>
  new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Send a valid API key: Authorization: Bearer <key>" } }), {
    status: 401,
    headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
  });

export const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });

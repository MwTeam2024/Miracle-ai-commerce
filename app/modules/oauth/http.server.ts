// JSON answers of the OAuth endpoints. CORS is open (no cookies are used there): browser-based MCP clients
// (for example the MCP Inspector) call the metadata, registration, token and revocation endpoints directly.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "600",
};

export function oauthJson(body: unknown, status = 200, opts: { cacheSeconds?: number } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": opts.cacheSeconds ? `public, max-age=${opts.cacheSeconds}` : "no-store",
      ...(opts.cacheSeconds ? {} : { Pragma: "no-cache" }),
    },
  });
}

export const oauthPreflight = () => new Response(null, { status: 204, headers: CORS });

export const oauthErrorJson = (error: string, description: string, status = 400) => oauthJson({ error, error_description: description }, status);

const MAX_BODY = 16 * 1024;

/** Form body (application/x-www-form-urlencoded, the OAuth standard) or JSON, as URLSearchParams. */
export async function readParams(request: Request): Promise<URLSearchParams> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("Request too large");
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = JSON.parse(text || "{}");
    const p = new URLSearchParams();
    if (body && typeof body === "object") {
      for (const [k, v] of Object.entries(body)) if (typeof v === "string" || typeof v === "number") p.set(k, String(v));
    }
    return p;
  }
  return new URLSearchParams(text);
}

/** client_id from the body, or from HTTP Basic (some public clients send "client_id:" there). */
export function clientIdOf(request: Request, params: URLSearchParams): string | null {
  const fromBody = params.get("client_id");
  if (fromBody) return fromBody;
  const m = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m) return null;
  try {
    const decoded = Buffer.from(m[1], "base64").toString("utf8");
    const id = decodeURIComponent(decoded.split(":")[0] ?? "");
    return id || null;
  } catch {
    return null;
  }
}

/** Reads a JSON body of at most MAX_BODY bytes. */
export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("Request too large");
  return JSON.parse(text);
}

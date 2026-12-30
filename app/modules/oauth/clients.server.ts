import type { OAuthClient } from "@prisma/client";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { systemDb } from "../../db.server";
import { env } from "../../env.server";
import { log } from "../observability/log.server";
import { ClientMetadataError, isMetadataClientId, parseMetadataDocument, parseRegistration, platformOf, randomToken, TTL, type ClientInfo } from "./oauth";

// AI apps as OAuth clients: registered at /oauth/register (RFC 7591), or a client ID that is the URL of its
// metadata document (CIMD; ChatGPT uses https://chatgpt.com/oauth/client.json). Both are public clients (PKCE).

export async function registerClient(body: unknown): Promise<OAuthClient> {
  const info = parseRegistration(body);
  return systemDb.oAuthClient.create({
    data: {
      clientId: randomToken("mac_client", 18),
      kind: "DYNAMIC",
      name: info.name,
      platform: platformOf(info.redirectUris),
      redirectUris: info.redirectUris,
      clientUri: info.clientUri,
      logoUri: info.logoUri,
    },
  });
}

/** RFC 7591 answer: what we stored. No client secret (public client). */
export function registrationResponse(c: OAuthClient) {
  return {
    client_id: c.clientId,
    client_id_issued_at: Math.floor(c.createdAt.getTime() / 1000),
    client_name: c.name,
    redirect_uris: c.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(c.clientUri ? { client_uri: c.clientUri } : {}),
    ...(c.logoUri ? { logo_uri: c.logoUri } : {}),
  };
}

export class UnknownClient extends Error {}

/** A registered client, or a metadata-document client (fetched and stored, refreshed after a day). */
export async function findClient(clientId: string | null | undefined): Promise<OAuthClient> {
  const id = String(clientId ?? "").trim();
  if (!id || id.length > 500) throw new UnknownClient("client_id is missing");
  const stored = await systemDb.oAuthClient.findUnique({ where: { clientId: id } });
  if (stored?.kind === "DYNAMIC") return stored;
  if (!isMetadataClientId(id)) throw new UnknownClient("Unknown client_id. Register at /oauth/register first.");
  const fresh = stored?.metadataFetchedAt && stored.metadataFetchedAt.getTime() > Date.now() - TTL.clientMetadataSec * 1000;
  if (stored && fresh) return stored;
  let info: ClientInfo;
  try {
    info = parseMetadataDocument(id, await fetchPublicJson(id));
  } catch (err) {
    // A stored copy keeps working for a while when the app's server is down.
    if (stored && stored.metadataFetchedAt && stored.metadataFetchedAt.getTime() > Date.now() - 7 * TTL.clientMetadataSec * 1000) {
      log.warn("client metadata refresh failed, using the stored copy", { client: id, error: String(err) });
      return stored;
    }
    throw new UnknownClient(err instanceof ClientMetadataError ? err.message : "The client's metadata document could not be read.");
  }
  const data = {
    name: info.name,
    platform: platformOf([id, ...info.redirectUris]),
    redirectUris: info.redirectUris,
    clientUri: info.clientUri,
    logoUri: info.logoUri,
    metadataFetchedAt: new Date(),
  };
  return systemDb.oAuthClient.upsert({
    where: { clientId: id },
    create: { clientId: id, kind: "METADATA_DOCUMENT", ...data },
    update: data,
  });
}

// ---------------------------------------------------------------- fetching a client's document safely

const MAX_BYTES = 20 * 1024;

/** Addresses on this machine or private networks: never fetched for a client (server-side request forgery). */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

async function fetchPublicJson(url: string): Promise<unknown> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("not https");
  if (env().NODE_ENV === "production" || isIP(u.hostname)) {
    const addresses = isIP(u.hostname) ? [{ address: u.hostname }] : await lookup(u.hostname, { all: true });
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new Error("the client's host is not public");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "error", headers: { Accept: "application/json" } });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) throw new Error("empty");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error("document too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    clearTimeout(timer);
  }
}

import type { OAuthToken } from "@prisma/client";
import { systemDb } from "../../db.server";
import { log } from "../observability/log.server";
import { narrowScopes, pkceMatches, randomToken, sameFamily, tokenHash, TTL, type McpResource } from "./oauth";

// Authorization codes, access tokens and refresh tokens for AI apps. Only hashes are stored.
// A token is tied to one buyer at one store (StoreConnection) and to the MCP URL it was asked for.

export class OAuthError extends Error {
  constructor(
    public error: "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type" | "invalid_scope" | "invalid_target",
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/** After the buyer logged in: their consent for this app at this store, and a one-time code. */
export async function issueCode(p: {
  merchantId: string;
  customerId: string;
  sessionId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
}): Promise<string> {
  const connection = await systemDb.storeConnection.upsert({
    where: { customerId_merchantId_clientId: { customerId: p.customerId, merchantId: p.merchantId, clientId: p.clientId } },
    create: { merchantId: p.merchantId, customerId: p.customerId, clientId: p.clientId, scopes: p.scopes },
    update: { status: "ACTIVE", scopes: p.scopes, revokedAt: null },
  });
  const code = randomToken("mac_code");
  await systemDb.oAuthCode.create({
    data: {
      merchantId: p.merchantId,
      codeHash: tokenHash(code),
      connectionId: connection.id,
      sessionId: p.sessionId,
      clientId: p.clientId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scopes: p.scopes,
      resource: p.resource,
      expiresAt: new Date(Date.now() + TTL.codeSec * 1000),
    },
  });
  return code;
}

export type TokenResponse = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };

async function issuePair(base: { merchantId: string; connectionId: string; sessionId: string; clientId: string; scopes: string[]; resource: string; familyId: string }): Promise<TokenResponse> {
  const access = randomToken("mac_at");
  const refresh = randomToken("mac_rt");
  const now = Date.now();
  await systemDb.oAuthToken.createMany({
    data: [
      { ...base, kind: "ACCESS", tokenHash: tokenHash(access), expiresAt: new Date(now + TTL.accessSec * 1000) },
      { ...base, kind: "REFRESH", tokenHash: tokenHash(refresh), expiresAt: new Date(now + TTL.refreshSec * 1000) },
    ],
  });
  return { access_token: access, token_type: "Bearer", expires_in: TTL.accessSec, refresh_token: refresh, scope: base.scopes.join(" ") };
}

const revokeFamily = (familyId: string) =>
  systemDb.oAuthToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });

/** grant_type=authorization_code */
export async function exchangeCode(p: { code: string; clientId: string; redirectUri: string; verifier: string; resource: string | null }): Promise<TokenResponse> {
  const row = await systemDb.oAuthCode.findUnique({ where: { codeHash: tokenHash(p.code) }, include: { connection: true } });
  if (!row) throw new OAuthError("invalid_grant", "The code is not valid");
  const used = await systemDb.oAuthCode.updateMany({ where: { id: row.id, consumedAt: null }, data: { consumedAt: new Date() } });
  if (used.count !== 1) {
    // A code used twice may have been stolen: everything issued from it is revoked (RFC 6749 4.1.2).
    await revokeFamily(row.id);
    log.warn("oauth code reused", { client: row.clientId });
    throw new OAuthError("invalid_grant", "The code was already used");
  }
  if (row.expiresAt.getTime() < Date.now()) throw new OAuthError("invalid_grant", "The code has expired");
  if (row.clientId !== p.clientId) throw new OAuthError("invalid_grant", "The code was issued to another client");
  if (row.redirectUri !== p.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request");
  if (!pkceMatches(p.verifier, row.codeChallenge)) throw new OAuthError("invalid_grant", "code_verifier does not match");
  if (p.resource && p.resource.replace(/\/+$/, "") !== row.resource) throw new OAuthError("invalid_target", "resource does not match the authorization request");
  if (row.connection.status !== "ACTIVE") throw new OAuthError("invalid_grant", "The buyer withdrew this connection");
  await systemDb.oAuthClient.updateMany({ where: { clientId: row.clientId }, data: { lastUsedAt: new Date() } });
  return issuePair({
    merchantId: row.merchantId,
    connectionId: row.connectionId,
    sessionId: row.sessionId,
    clientId: row.clientId,
    scopes: row.scopes,
    resource: row.resource,
    familyId: row.id,
  });
}

/** grant_type=refresh_token: a new pair every time; an old refresh token used again ends the whole login. */
export async function refreshTokens(p: { refreshToken: string; clientId: string; scope: string | null; resource: string | null }): Promise<TokenResponse> {
  const row = await systemDb.oAuthToken.findUnique({ where: { tokenHash: tokenHash(p.refreshToken) }, include: { connection: true } });
  if (!row || row.kind !== "REFRESH") throw new OAuthError("invalid_grant", "The refresh token is not valid");
  if (row.clientId !== p.clientId) throw new OAuthError("invalid_grant", "The refresh token was issued to another client");
  if (row.revokedAt) throw new OAuthError("invalid_grant", "The refresh token was revoked");
  const used = await systemDb.oAuthToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (used.count !== 1) {
    await revokeFamily(row.familyId);
    log.warn("oauth refresh token reused: login revoked", { client: row.clientId });
    throw new OAuthError("invalid_grant", "The refresh token was already used");
  }
  if (row.expiresAt.getTime() < Date.now()) throw new OAuthError("invalid_grant", "The refresh token has expired");
  if (row.connection.status !== "ACTIVE") throw new OAuthError("invalid_grant", "The buyer withdrew this connection");
  if (p.resource && p.resource.replace(/\/+$/, "") !== row.resource) throw new OAuthError("invalid_target", "resource does not match the original request");
  const session = await systemDb.customerSession.findUnique({ where: { id: row.sessionId }, select: { status: true, expiresAt: true } });
  if (!session || session.status !== "ACTIVE" || session.expiresAt.getTime() < Date.now()) {
    throw new OAuthError("invalid_grant", "The buyer's login has ended. Connect again.");
  }
  const scopes = narrowScopes(row.scopes, p.scope);
  if (!scopes) throw new OAuthError("invalid_scope", "A refresh cannot add scopes");
  // The old access tokens of this login stop now; the new pair replaces them.
  await systemDb.oAuthToken.updateMany({ where: { familyId: row.familyId, kind: "ACCESS", revokedAt: null }, data: { revokedAt: new Date() } });
  return issuePair({
    merchantId: row.merchantId,
    connectionId: row.connectionId,
    sessionId: row.sessionId,
    clientId: row.clientId,
    scopes,
    resource: row.resource,
    familyId: row.familyId,
  });
}

/** RFC 7009: always "ok"; a refresh token ends its whole login, an access token only itself. */
export async function revokeToken(token: string, clientId: string | null): Promise<void> {
  const row = await systemDb.oAuthToken.findUnique({ where: { tokenHash: tokenHash(token) } });
  if (!row || (clientId && row.clientId !== clientId)) return;
  if (row.kind === "REFRESH") await revokeFamily(row.familyId);
  else await systemDb.oAuthToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
}

/** Who is calling the MCP server: built only from a verified token, never from tool arguments. */
export type BuyerAuth = {
  tokenId: string;
  customerId: string;
  merchantId: string;
  sessionId: string;
  clientId: string;
  scopes: string[];
};

export type VerifyResult = { ok: true; auth: BuyerAuth } | { ok: false; reason: string };

export async function verifyAccessToken(token: string, resource: McpResource, origin: string): Promise<VerifyResult> {
  let row: (OAuthToken & { connection: { status: string; customerId: string } }) | null = null;
  try {
    row = await systemDb.oAuthToken.findUnique({
      where: { tokenHash: tokenHash(token) },
      include: { connection: { select: { status: true, customerId: true } } },
    });
  } catch (err) {
    log.error("access token lookup failed", err);
    throw err;
  }
  if (!row || row.kind !== "ACCESS") return { ok: false, reason: "The access token is not valid" };
  if (row.revokedAt) return { ok: false, reason: "The access token was revoked" };
  if (row.expiresAt.getTime() < Date.now()) return { ok: false, reason: "The access token has expired" };
  if (row.connection.status !== "ACTIVE") return { ok: false, reason: "The buyer withdrew this connection" };
  if (!sameFamily(row.resource, resource, origin)) return { ok: false, reason: "The access token is for another MCP address" };
  return {
    ok: true,
    auth: {
      tokenId: row.id,
      customerId: row.connection.customerId,
      merchantId: row.merchantId,
      sessionId: row.sessionId,
      clientId: row.clientId,
      scopes: row.scopes,
    },
  };
}

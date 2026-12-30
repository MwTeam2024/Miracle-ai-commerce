import type { CustomerLoginRequest, CustomerSessionKind } from "@prisma/client";
import { systemDb } from "../../db.server";
import { apiUrl, appUrl, authUrl, CUSTOMER_CALLBACK_PATH, customerRedirectUri, sharedCookieDomain } from "../../env.server";
import { log } from "../observability/log.server";
import { TTL, tokenHash } from "../oauth/oauth";
import { decrypt, encrypt, hashIdentifier } from "../security/crypto.server";
import { canonicalEmail, randomId } from "../security/identity";
import {
  checkIdToken,
  customerAuthorizeUrl,
  customerGid,
  newLoginSecrets,
  parseCustomerApiDiscovery,
  parseOpenIdConfiguration,
  parseTokenResponse,
  tokenRequestBody,
  type CustomerAuthConfig,
} from "./customer-auth";

// Buyer login at one store with the store's Shopify customer account (see customer-auth.ts).
// Used by our store pages (WEB: cookie session) and by /oauth/authorize for AI apps (OAUTH: session behind the grant).
// The store needs "customer accounts" switched on, and the app needs protected customer data access (name, email).

export { CUSTOMER_CALLBACK_PATH, customerRedirectUri };

export function customerClientId(): string {
  const id = process.env.SHOPIFY_API_KEY;
  if (!id) throw new CustomerLoginUnavailable("The app's client ID (SHOPIFY_API_KEY) is not set");
  return id;
}

/** The store cannot log buyers in (customer accounts off, or our app has no access). Message is for the buyer. */
export class CustomerLoginUnavailable extends Error {}

/** A login that cannot finish. Message is for the buyer. */
export class CustomerLoginFailed extends Error {
  constructor(
    message: string,
    public request: CustomerLoginRequest | null = null,
    public code: "access_denied" | "server_error" | "invalid_request" = "server_error",
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- discovery

type Discovery = { auth: CustomerAuthConfig; graphqlApi: string };
const discoveryCache = new Map<string, { value: Discovery; until: number }>();
const DISCOVERY_TTL_MS = 3600 * 1000;
const TIMEOUT_MS = 10000;

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/** The store's login and Customer Account API addresses, from its well-known documents (cached 1 hour). */
export async function discoverCustomerAccounts(shopDomain: string): Promise<Discovery> {
  const hit = discoveryCache.get(shopDomain);
  if (hit && hit.until > Date.now()) return hit.value;
  try {
    const [oidc, api] = await Promise.all([
      fetchJson(`https://${shopDomain}/.well-known/openid-configuration`),
      fetchJson(`https://${shopDomain}/.well-known/customer-account-api`),
    ]);
    if (oidc.status !== 200 || api.status !== 200) throw new Error(`HTTP ${oidc.status}/${api.status}`);
    const value = { auth: parseOpenIdConfiguration(oidc.body), graphqlApi: parseCustomerApiDiscovery(api.body).graphqlApi };
    discoveryCache.set(shopDomain, { value, until: Date.now() + DISCOVERY_TTL_MS });
    return value;
  } catch (err) {
    log.warn("customer login discovery failed", { shop: shopDomain, error: String(err) });
    throw new CustomerLoginUnavailable("This store does not offer customer login right now.");
  }
}

export type BuyerLoginReadiness = { ready: boolean; problem: string | null };

/**
 * Can buyers log in at this store? (onboarding check, shown to the merchant). Checks what we can see from outside:
 * the store publishes its customer account login. Shopify's approval of our app for customer data and the store's
 * "new customer accounts" setting show up here only as a failed login discovery.
 */
export async function buyerLoginReadiness(shopDomain: string): Promise<BuyerLoginReadiness> {
  if (!process.env.SHOPIFY_API_KEY) return { ready: false, problem: "The app's client ID (SHOPIFY_API_KEY) is not set on the server." };
  try {
    await discoverCustomerAccounts(shopDomain);
    return { ready: true, problem: null };
  } catch {
    return {
      ready: false,
      problem:
        "Your store does not offer customer account login yet. In Shopify admin open Settings → Customer accounts and choose " +
        "customer accounts (the new version). A store with a password page may also block it.",
    };
  }
}

// ---------------------------------------------------------------- start

export type LoginStart =
  | { purpose: "WEB"; returnTo: string; linkCustomerId?: string | null }
  | {
      purpose: "OAUTH";
      clientId: string;
      redirectUri: string;
      clientState: string | null;
      codeChallenge: string;
      scopes: string[];
      resource: string;
    };

/** Saves the login in progress and returns the store's login page URL. browserKey ties the login to this browser. */
export async function startCustomerLogin(merchantId: string, browserKey: string, start: LoginStart): Promise<string> {
  const merchant = await systemDb.merchant.findUnique({ where: { id: merchantId }, select: { shopDomain: true } });
  if (!merchant) throw new CustomerLoginUnavailable("Store not found");
  const { auth } = await discoverCustomerAccounts(merchant.shopDomain);
  const s = newLoginSecrets();
  const stateHash = tokenHash(s.state);
  await systemDb.customerLoginRequest.create({
    data: {
      merchantId,
      stateHash,
      purpose: start.purpose,
      browserKeyHash: tokenHash(browserKey),
      shopifyVerifierEnc: await encrypt(s.verifier, `login:${stateHash}`),
      shopifyNonce: s.nonce,
      ...(start.purpose === "OAUTH"
        ? {
            clientId: start.clientId,
            redirectUri: start.redirectUri,
            clientState: start.clientState,
            codeChallenge: start.codeChallenge,
            scopes: start.scopes,
            resource: start.resource,
          }
        : { returnTo: start.returnTo, linkCustomerId: start.linkCustomerId ?? null }),
      expiresAt: new Date(Date.now() + TTL.loginRequestSec * 1000),
    },
  });
  return customerAuthorizeUrl(auth, { clientId: customerClientId(), redirectUri: customerRedirectUri(), state: s.state, nonce: s.nonce, challenge: s.challenge });
}

// ---------------------------------------------------------------- finish

const PROFILE_QUERY = "query { customer { id firstName lastName emailAddress { emailAddress } } }";

export type CustomerProfile = { gid: string; email: string | null; firstName: string | null; lastName: string | null };

/** The logged-in buyer from the Customer Account API (raw token in Authorization, no "Bearer"). */
export async function fetchCustomerProfile(graphqlApi: string, accessToken: string): Promise<CustomerProfile> {
  const r = await fetchJson(graphqlApi, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: accessToken },
    body: JSON.stringify({ query: PROFILE_QUERY }),
  });
  const c = r.body?.data?.customer;
  if (r.status !== 200 || !c) {
    log.warn("customer profile failed", { status: r.status, errors: JSON.stringify(r.body?.errors ?? null).slice(0, 300) });
    throw new CustomerLoginFailed("The store did not return your account. Please try again.");
  }
  return {
    gid: customerGid(c.id),
    email: typeof c.emailAddress?.emailAddress === "string" ? c.emailAddress.emailAddress : null,
    firstName: typeof c.firstName === "string" ? c.firstName : null,
    lastName: typeof c.lastName === "string" ? c.lastName : null,
  };
}

export type LoginResult = { request: CustomerLoginRequest; merchantId: string; customerId: string; accountId: string; sessionId: string };

/**
 * The store sent the buyer back. One use per login; the browser must be the one that started it; the code is
 * exchanged with our PKCE verifier; then the buyer's account at this store is found or created.
 */
export async function finishCustomerLogin(
  params: { state: string | null; code: string | null; error: string | null },
  browserKey: string | null,
): Promise<LoginResult> {
  if (!params.state) throw new CustomerLoginFailed("This login link is not valid. Please start again.", null, "invalid_request");
  const request = await systemDb.customerLoginRequest.findUnique({ where: { stateHash: tokenHash(params.state) } });
  if (!request) throw new CustomerLoginFailed("This login link is not valid or has expired. Please start again.", null, "invalid_request");
  const used = await systemDb.customerLoginRequest.updateMany({
    where: { id: request.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (used.count !== 1) throw new CustomerLoginFailed("This login has expired or was already used. Please start again.", request, "invalid_request");
  if (!browserKey || tokenHash(browserKey) !== request.browserKeyHash) {
    throw new CustomerLoginFailed("Please finish the login in the same browser where you started it.", request, "access_denied");
  }
  if (params.error || !params.code) {
    throw new CustomerLoginFailed(params.error === "access_denied" ? "The login was cancelled." : "The store could not log you in.", request, "access_denied");
  }

  const merchant = await systemDb.merchant.findUnique({ where: { id: request.merchantId }, select: { shopDomain: true } });
  if (!merchant) throw new CustomerLoginFailed("This store is not available.", request);
  const discovery = await discoverCustomerAccounts(merchant.shopDomain);
  const verifier = await decrypt(request.shopifyVerifierEnc, `login:${request.stateHash}`);
  const clientId = customerClientId();
  const res = await fetchJson(discovery.auth.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenRequestBody({ clientId, redirectUri: customerRedirectUri(), code: params.code, verifier }).toString(),
  });
  if (res.status !== 200) {
    log.warn("customer token exchange failed", { shop: merchant.shopDomain, status: res.status, error: String(res.body?.error ?? "") });
    throw new CustomerLoginFailed("The store could not log you in. Please try again.", request);
  }
  const tokens = parseTokenResponse(res.body);
  if (tokens.idToken) {
    try {
      checkIdToken(tokens.idToken, { issuer: discovery.auth.issuer, clientId, nonce: request.shopifyNonce });
    } catch (err) {
      log.warn("customer id token refused", { shop: merchant.shopDomain, error: String(err) });
      throw new CustomerLoginFailed("The store's login answer could not be checked. Please try again.", request);
    }
  }
  const profile = await fetchCustomerProfile(discovery.graphqlApi, tokens.accessToken);
  const { customerId, accountId } = await upsertAccount(request, profile);

  const sessionId = randomId("cs");
  const kind: CustomerSessionKind = request.purpose;
  const now = Date.now();
  if (kind === "WEB") {
    // One web session per browser and store.
    await systemDb.customerSession.updateMany({
      where: { merchantId: request.merchantId, browserKeyHash: request.browserKeyHash, kind: "WEB", status: "ACTIVE" },
      data: { status: "REVOKED" },
    });
  }
  await systemDb.customerSession.create({
    data: {
      id: sessionId,
      merchantId: request.merchantId,
      customerId,
      accountId,
      kind,
      browserKeyHash: kind === "WEB" ? request.browserKeyHash : null,
      shopifyTokenEnc: await encrypt(tokens.accessToken, `customer-session:${sessionId}`),
      shopifyTokenExpiresAt: new Date(now + tokens.expiresIn * 1000),
      expiresAt: new Date(now + (kind === "WEB" ? TTL.webSessionSec : TTL.oauthSessionSec) * 1000),
      lastUsedAt: new Date(now),
    },
  });
  await systemDb.customer.update({ where: { id: customerId }, data: { lastLoginAt: new Date(now) } });
  await systemDb.auditLog.create({
    data: { merchantId: request.merchantId, actorType: "BUYER", actorId: customerId, action: "customer.login", targetType: "customer_session", targetId: sessionId, metadata: { purpose: kind } },
  });
  return { request, merchantId: request.merchantId, customerId, accountId, sessionId };
}

/** Same Shopify customer at the same store = same buyer. Never matched by email across stores. */
async function upsertAccount(request: CustomerLoginRequest, profile: CustomerProfile) {
  const email = canonicalEmail(profile.email);
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(" ").trim();
  const existing = await systemDb.storeCustomerAccount.findUnique({
    where: { merchantId_shopifyCustomerGid: { merchantId: request.merchantId, shopifyCustomerGid: profile.gid } },
  });
  const personal = async (accountId: string) => ({
    emailEnc: email ? await encrypt(email, `account:${accountId}:email`) : null,
    emailHash: email ? await hashIdentifier(email) : null,
    nameEnc: name ? await encrypt(name, `account:${accountId}:name`) : null,
    lastLoginAt: new Date(),
  });
  if (existing) {
    await systemDb.storeCustomerAccount.update({ where: { id: existing.id }, data: await personal(existing.id) });
    return { customerId: existing.customerId, accountId: existing.id };
  }
  // Same browser, already logged in at another store: add this store to that buyer (their own action, not an email match).
  let customerId: string | null = null;
  if (request.purpose === "WEB" && request.linkCustomerId) {
    const taken = await systemDb.storeCustomerAccount.findUnique({
      where: { merchantId_customerId: { merchantId: request.merchantId, customerId: request.linkCustomerId } },
      select: { id: true },
    });
    const exists = await systemDb.customer.findUnique({ where: { id: request.linkCustomerId }, select: { id: true } });
    if (!taken && exists) customerId = request.linkCustomerId;
  }
  customerId ??= (await systemDb.customer.create({ data: {} })).id;
  const accountId = randomId("sca");
  await systemDb.storeCustomerAccount.create({
    data: { id: accountId, merchantId: request.merchantId, customerId, shopifyCustomerGid: profile.gid, ...(await personal(accountId)) },
  });
  return { customerId, accountId };
}

// ---------------------------------------------------------------- using a session

/** The store's access token for the buyer (to log them in at checkout), while it is still valid. */
export async function buyerShopifyToken(sessionId: string): Promise<string | null> {
  const s = await systemDb.customerSession.findUnique({ where: { id: sessionId } });
  if (!s || s.status !== "ACTIVE" || !s.shopifyTokenEnc || !s.shopifyTokenExpiresAt) return null;
  if (s.shopifyTokenExpiresAt.getTime() < Date.now() + 120_000) return null;
  return decrypt(s.shopifyTokenEnc, `customer-session:${s.id}`);
}

/** Name and email of the buyer's account at the store (for the buyer themselves). */
export async function accountProfile(accountId: string): Promise<{ name: string | null; email: string | null } | null> {
  const a = await systemDb.storeCustomerAccount.findUnique({ where: { id: accountId } });
  if (!a) return null;
  return {
    name: a.nameEnc ? await decrypt(a.nameEnc, `account:${a.id}:name`) : null,
    email: a.emailEnc ? await decrypt(a.emailEnc, `account:${a.id}:email`) : null,
  };
}

// ---------------------------------------------------------------- web sessions (our store pages)

const COOKIE_MAX_AGE = 365 * 24 * 3600;

/**
 * One random key per browser (cookie). Sessions are per store; the key only finds them.
 * One host: a host-only cookie (__Host-). Site, OAuth server and API on subdomains of one domain: a cookie for that
 * domain (__Secure-), so the login callback sees the key the page set.
 */
function buyerCookie(): { name: string; attrs: string } {
  const secure = appUrl().startsWith("https://");
  const domain = sharedCookieDomain([appUrl(), authUrl(), apiUrl(), customerRedirectUri()]);
  if (!secure) return { name: "mac_buyer", attrs: "" };
  return domain ? { name: "__Secure-mac_buyer", attrs: `; Secure; Domain=${domain}` } : { name: "__Host-mac_buyer", attrs: "; Secure" };
}

export function buyerCookieName() {
  return buyerCookie().name;
}

export function readBrowserKey(request: Request): string | null {
  const name = buyerCookieName();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return /^[A-Za-z0-9_-]{32,100}$/.test(v) ? v : null;
    }
  }
  return null;
}

/** The browser's key, and a Set-Cookie header when it is new. */
export function ensureBrowserKey(request: Request): { key: string; setCookie: string | null } {
  const key = readBrowserKey(request);
  if (key) return { key, setCookie: null };
  const fresh = randomId("bk").replace(/^bk_/, "") + randomId("bk").replace(/^bk_/, "");
  const c = buyerCookie();
  return { key: fresh, setCookie: `${c.name}=${fresh}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}${c.attrs}` };
}

export type WebBuyer = { sessionId: string; customerId: string; accountId: string; merchantId: string };

/** The buyer logged in at this store in this browser, or null. */
export async function webBuyer(request: Request, merchantId: string): Promise<WebBuyer | null> {
  const key = readBrowserKey(request);
  if (!key) return null;
  const s = await systemDb.customerSession.findFirst({
    where: { browserKeyHash: tokenHash(key), merchantId, kind: "WEB", status: "ACTIVE", expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  return s ? { sessionId: s.id, customerId: s.customerId, accountId: s.accountId, merchantId: s.merchantId } : null;
}

/** A buyer logged in at any store in this browser (to add another store to the same buyer). */
export async function anyWebCustomerId(request: Request): Promise<string | null> {
  const key = readBrowserKey(request);
  if (!key) return null;
  const s = await systemDb.customerSession.findFirst({
    where: { browserKeyHash: tokenHash(key), kind: "WEB", status: "ACTIVE", expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: { customerId: true },
  });
  return s?.customerId ?? null;
}

/** Log out of one store, or of every store in this browser. */
export async function webLogout(request: Request, merchantId?: string | null): Promise<number> {
  const key = readBrowserKey(request);
  if (!key) return 0;
  const r = await systemDb.customerSession.updateMany({
    where: { browserKeyHash: tokenHash(key), kind: "WEB", status: "ACTIVE", ...(merchantId ? { merchantId } : {}) },
    data: { status: "REVOKED" },
  });
  return r.count;
}

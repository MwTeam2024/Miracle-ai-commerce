import { randomBytes } from "node:crypto";
import type { SessionStorage } from "@shopify/shopify-app-session-storage";
import { Session } from "@shopify/shopify-app-react-router/server";
import type { PrismaClient, ShopifyCredential } from "@prisma/client";
import { decrypt, encrypt } from "../security/crypto.server";
import { slugFromShop } from "../marketplace/slug";

// Shopify session storage on the shopify_credentials table. Unlike the stock Prisma storage,
// access and refresh tokens (and online user details) are stored encrypted. The row id is used as
// additional authenticated data, so an encrypted token cannot be copied to another row.

type Enc = (plain: string, aad: string) => Promise<string>;
type Dec = (stored: string, aad: string) => Promise<string>;

export type CredentialData = Omit<ShopifyCredential, "merchantId" | "createdAt" | "updatedAt">;

export async function sessionToRow(session: Session, enc: Enc): Promise<CredentialData> {
  if (!session.accessToken) throw new Error("Refusing to store a session without an access token");
  const user = session.onlineAccessInfo?.associated_user;
  return {
    id: session.id,
    kind: session.isOnline ? "ONLINE_SESSION" : "OFFLINE_SESSION",
    shop: session.shop,
    state: session.state ?? null,
    isOnline: session.isOnline,
    scope: session.scope ?? null,
    expires: session.expires ?? null,
    accessTokenEnc: await enc(session.accessToken, session.id),
    refreshTokenEnc: session.refreshToken ? await enc(session.refreshToken, session.id) : null,
    refreshTokenExpires: session.refreshTokenExpires ?? null,
    userId: user?.id != null ? BigInt(user.id) : null,
    onlineInfoEnc: session.onlineAccessInfo ? await enc(JSON.stringify(session.onlineAccessInfo), session.id) : null,
    accountOwner: Boolean(user?.account_owner),
    locale: user?.locale ?? null,
  };
}

export async function rowToSession(row: CredentialData, dec: Dec): Promise<Session> {
  const session = new Session({
    id: row.id,
    shop: row.shop,
    state: row.state ?? "",
    isOnline: row.isOnline,
    scope: row.scope ?? undefined,
    expires: row.expires ?? undefined,
    accessToken: await dec(row.accessTokenEnc, row.id),
    refreshToken: row.refreshTokenEnc ? await dec(row.refreshTokenEnc, row.id) : undefined,
    refreshTokenExpires: row.refreshTokenExpires ?? undefined,
  });
  if (row.onlineInfoEnc) session.onlineAccessInfo = JSON.parse(await dec(row.onlineInfoEnc, row.id));
  return session;
}

const SESSION_KINDS = ["OFFLINE_SESSION", "ONLINE_SESSION"] as const;

export class EncryptedSessionStorage implements SessionStorage {
  constructor(
    private db: PrismaClient,
    private enc: Enc = encrypt,
    private dec: Dec = decrypt,
  ) {}

  /** Finds the merchant for a shop, creating it on first install or re-opening it after an uninstall. */
  private async merchantIdFor(shop: string): Promise<string> {
    const found = await this.db.merchant.findUnique({ where: { shopDomain: shop }, select: { id: true, status: true } });
    if (!found) {
      // Public address: the myshopify handle (unique like the domain; the merchant may change it in Settings).
      let slug = slugFromShop(shop);
      if (await this.db.merchant.findUnique({ where: { slug }, select: { id: true } })) slug = `${slug.slice(0, 56)}-${randomBytes(3).toString("hex")}`;
      const created = await this.db.merchant.create({ data: { shopDomain: shop, name: shop, slug } });
      return created.id;
    }
    if (found.status === "UNINSTALLED" || found.status === "DELETED") {
      await this.db.merchant.update({
        where: { id: found.id },
        data: { status: "INSTALLING", uninstalledAt: null, dataDeleteAfter: null, installedAt: new Date() },
      });
    }
    return found.id;
  }

  async storeSession(session: Session): Promise<boolean> {
    const merchantId = await this.merchantIdFor(session.shop);
    const data = await sessionToRow(session, this.enc);
    await this.db.shopifyCredential.upsert({
      where: { id: session.id },
      create: { ...data, merchantId },
      update: { ...data, merchantId },
    });
    return true;
  }

  async loadSession(id: string): Promise<Session | undefined> {
    const row = await this.db.shopifyCredential.findFirst({ where: { id, kind: { in: [...SESSION_KINDS] } } });
    return row ? rowToSession(row, this.dec) : undefined;
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.deleteSessions([id]);
  }

  async deleteSessions(ids: string[]): Promise<boolean> {
    await this.db.shopifyCredential.deleteMany({ where: { id: { in: ids }, kind: { in: [...SESSION_KINDS] } } });
    return true;
  }

  async findSessionsByShop(shop: string): Promise<Session[]> {
    const rows = await this.db.shopifyCredential.findMany({ where: { shop, kind: { in: [...SESSION_KINDS] } } });
    return Promise.all(rows.map((r) => rowToSession(r, this.dec)));
  }
}

// ---- Storefront API token (one per shop, used later for carts and live price checks)

export const storefrontCredentialId = (shop: string) => `storefront_${shop}`;

export async function saveStorefrontToken(db: PrismaClient, merchantId: string, shop: string, token: string, scope: string) {
  const id = storefrontCredentialId(shop);
  const accessTokenEnc = await encrypt(token, id);
  await db.shopifyCredential.upsert({
    where: { id },
    create: { id, merchantId, kind: "STOREFRONT_TOKEN", shop, accessTokenEnc, scope },
    update: { accessTokenEnc, scope },
  });
}

export async function loadStorefrontToken(db: PrismaClient, shop: string): Promise<string | undefined> {
  const id = storefrontCredentialId(shop);
  const row = await db.shopifyCredential.findUnique({ where: { id } });
  return row ? decrypt(row.accessTokenEnc, id) : undefined;
}

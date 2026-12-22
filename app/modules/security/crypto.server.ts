import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

// AES-256-GCM for secrets (Shopify tokens) and temporary buyer data.
// Stored format: "v<keyVersion>:<iv b64>:<tag b64>:<ciphertext b64>".

export type KeyRing = { current: number; keys: Map<number, Buffer> };

export function parseKeyRing(spec: string): KeyRing {
  const keys = new Map<number, Buffer>();
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d+):(.+)$/.exec(part);
    if (!m) throw new Error("APP_ENCRYPTION_KEYS: each entry must look like 1:<base64 key>");
    const version = Number(m[1]);
    const key = Buffer.from(m[2], "base64");
    if (key.length !== 32) throw new Error(`APP_ENCRYPTION_KEYS: key ${version} must be 32 bytes`);
    if (keys.has(version)) throw new Error(`APP_ENCRYPTION_KEYS: key ${version} is listed twice`);
    keys.set(version, key);
  }
  if (keys.size === 0) throw new Error("APP_ENCRYPTION_KEYS is empty");
  return { current: Math.max(...keys.keys()), keys };
}

export function encryptWith(ring: KeyRing, plain: string, aad = ""): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ring.keys.get(ring.current)!, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${ring.current}:${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

export function decryptWith(ring: KeyRing, stored: string, aad = ""): string {
  const m = /^v(\d+):([^:]+):([^:]+):([^:]*)$/.exec(stored);
  if (!m) throw new Error("Encrypted value has an unknown format");
  const key = ring.keys.get(Number(m[1]));
  if (!key) throw new Error(`Encryption key v${m[1]} is not configured`);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(m[2], "base64"));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(m[3], "base64"));
  return Buffer.concat([decipher.update(Buffer.from(m[4], "base64")), decipher.final()]).toString("utf8");
}

/** True when the value was encrypted with an older key and should be re-encrypted. */
export function needsRotation(ring: KeyRing, stored: string): boolean {
  return !stored.startsWith(`v${ring.current}:`);
}

/** One-way hash for buyer identifiers such as phone numbers (HMAC-SHA256, hex). */
export function hashWith(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value.trim().toLowerCase()).digest("hex");
}

// ---- process-wide helpers using the configured keys

let ring: KeyRing | undefined;

async function keyRing(): Promise<KeyRing> {
  if (!ring) {
    const { env } = await import("../../env.server");
    ring = parseKeyRing(env().APP_ENCRYPTION_KEYS);
  }
  return ring;
}

export async function encrypt(plain: string, aad = ""): Promise<string> {
  return encryptWith(await keyRing(), plain, aad);
}

export async function decrypt(stored: string, aad = ""): Promise<string> {
  return decryptWith(await keyRing(), stored, aad);
}

/** True when a stored value uses an older key than the newest one in APP_ENCRYPTION_KEYS (scripts/rotate-keys.ts). */
export async function usesOldKey(stored: string): Promise<boolean> {
  return needsRotation(await keyRing(), stored);
}

export async function hashIdentifier(value: string): Promise<string> {
  const { env } = await import("../../env.server");
  return hashWith(env().APP_HASH_SECRET, value);
}

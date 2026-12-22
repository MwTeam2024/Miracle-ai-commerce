import { describe, expect, it } from "vitest";
import {
  decrypt,
  decryptWith,
  encrypt,
  encryptWith,
  hashIdentifier,
  hashWith,
  needsRotation,
  parseKeyRing,
} from "../app/modules/security/crypto.server";

const key = (n: number) => Buffer.alloc(32, n).toString("base64");

describe("key ring", () => {
  it("encrypts new values with the highest key version", () => {
    const ring = parseKeyRing(`1:${key(1)}, 2:${key(2)}`);
    expect(ring.current).toBe(2);
    expect(encryptWith(ring, "x").startsWith("v2:")).toBe(true);
  });

  it("rejects bad settings", () => {
    expect(() => parseKeyRing("")).toThrow(/empty/);
    expect(() => parseKeyRing("abc")).toThrow(/1:<base64 key>/);
    expect(() => parseKeyRing(`1:${Buffer.alloc(16).toString("base64")}`)).toThrow(/32 bytes/);
    expect(() => parseKeyRing(`1:${key(1)},1:${key(2)}`)).toThrow(/twice/);
  });
});

describe("encryption (AES-256-GCM)", () => {
  const ring = parseKeyRing(`1:${key(1)}`);

  it("round-trips text, including non-ASCII", () => {
    const stored = encryptWith(ring, "shpat_secret ₹ टोकन");
    expect(stored).not.toContain("shpat_secret");
    expect(decryptWith(ring, stored)).toBe("shpat_secret ₹ टोकन");
  });

  it("gives a different ciphertext every time", () => {
    expect(encryptWith(ring, "same")).not.toBe(encryptWith(ring, "same"));
  });

  it("binds the value to its context", () => {
    const stored = encryptWith(ring, "token", "shop-a.myshopify.com");
    expect(decryptWith(ring, stored, "shop-a.myshopify.com")).toBe("token");
    expect(() => decryptWith(ring, stored, "shop-b.myshopify.com")).toThrow();
  });

  it("detects a changed ciphertext", () => {
    const parts = encryptWith(ring, "token").split(":");
    const data = Buffer.from(parts[3], "base64");
    data[0] ^= 1;
    parts[3] = data.toString("base64");
    expect(() => decryptWith(ring, parts.join(":"))).toThrow();
  });

  it("reads values from an older key and flags them for rotation", () => {
    const old = encryptWith(ring, "token");
    const newer = parseKeyRing(`1:${key(1)},2:${key(2)}`);
    expect(decryptWith(newer, old)).toBe("token");
    expect(needsRotation(newer, old)).toBe(true);
    expect(needsRotation(newer, encryptWith(newer, "token"))).toBe(false);
  });

  it("fails clearly for an unknown key or format", () => {
    const other = parseKeyRing(`3:${key(3)}`);
    expect(() => decryptWith(ring, encryptWith(other, "x"))).toThrow(/v3 is not configured/);
    expect(() => decryptWith(ring, "plain text")).toThrow(/unknown format/);
  });

  it("uses APP_ENCRYPTION_KEYS in the process-wide helpers", async () => {
    const stored = await encrypt("hello", "aad");
    expect(await decrypt(stored, "aad")).toBe("hello");
  });
});

describe("identifier hashes", () => {
  it("are stable, ignore case and spaces, and depend on the secret", async () => {
    expect(hashWith("k", " A@B.com ")).toBe(hashWith("k", "a@b.com"));
    expect(hashWith("k", "a@b.com")).not.toBe(hashWith("k2", "a@b.com"));
    expect(await hashIdentifier("919876543210")).toMatch(/^[0-9a-f]{64}$/);
  });
});

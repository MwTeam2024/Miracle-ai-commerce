import { describe, expect, it } from "vitest";
import { checkIndianAddress } from "../app/modules/commerce/india";
import { canonicalEmail, canonicalPhone, indianMobile, maskPhone, randomId } from "../app/modules/security/identity";

describe("canonicalPhone", () => {
  it.each([
    ["98765 43210", "919876543210"],
    ["+91 98765-43210", "919876543210"],
    ["09876543210", "919876543210"],
    ["+1 (415) 555-0100", "14155550100"],
  ])("%s → %s", (raw, out) => expect(canonicalPhone(raw)).toBe(out));

  it("rejects values that are not phone numbers", () => {
    expect(canonicalPhone("")).toBeNull();
    expect(canonicalPhone(null)).toBeNull();
    expect(canonicalPhone("12345")).toBeNull();
    expect(canonicalPhone("1".repeat(16))).toBeNull();
  });
});

describe("indianMobile", () => {
  it("accepts Indian mobile numbers with or without +91 or 0", () => {
    expect(indianMobile("+91 98765 43210")).toBe("9876543210");
    expect(indianMobile("09876543210")).toBe("9876543210");
    expect(indianMobile("919876543210")).toBe("9876543210");
  });
  it("rejects other numbers", () => {
    expect(indianMobile("+1 415 555 0100")).toBeNull();
    expect(indianMobile("5876543210")).toBeNull();
    expect(indianMobile("98765")).toBeNull();
  });
});

describe("email, masking and ids", () => {
  it("normalises emails", () => {
    expect(canonicalEmail(" Buyer@Example.COM ")).toBe("buyer@example.com");
    expect(canonicalEmail("not-an-email")).toBeNull();
    expect(canonicalEmail("a@b")).toBeNull();
  });
  it("masks phone numbers", () => {
    expect(maskPhone("919876543210")).toBe("+91 ******3210");
    expect(maskPhone("9876543210")).toBe("******3210");
  });
  it("makes unguessable ids", () => {
    const id = randomId("chk");
    expect(id).toMatch(/^chk_[A-Za-z0-9_-]{24}$/);
    expect(randomId("chk")).not.toBe(id);
  });
});

describe("checkIndianAddress (COD details)", () => {
  const good = { name: "Asha  Verma", phone: "+91 98765 43210", address: "12 MG Road, Model Town", city: "Ludhiana", state: "punjab", pincode: "141 001", email: "Asha@Example.com" };

  it("cleans a valid address", () => {
    expect(checkIndianAddress(good)).toMatchObject({
      firstName: "Asha",
      lastName: "Verma",
      phone: "+919876543210",
      phoneDigits: "919876543210",
      phoneMasked: "+91 ******3210",
      stateCode: "PB",
      stateName: "Punjab",
      zip: "141001",
      email: "asha@example.com",
    });
  });

  it("understands state codes and old names", () => {
    expect(checkIndianAddress({ ...good, state: "DL" }).stateCode).toBe("DL");
    expect(checkIndianAddress({ ...good, state: "New Delhi" }).stateCode).toBe("DL");
    expect(checkIndianAddress({ ...good, state: "Orissa" }).stateCode).toBe("OR");
  });

  it.each([
    ["name", { name: "A" }],
    ["phone", { phone: "12345" }],
    ["address", { address: "12" }],
    ["city", { city: "" }],
    ["state", { state: "Atlantis" }],
    ["pincode", { pincode: "041001" }],
    ["email", { email: "nope" }],
    ["missing email", { email: "" }],
  ])("rejects a bad %s", (_field, change) => {
    expect(() => checkIndianAddress({ ...good, ...change })).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import { codOtpPrompt } from "../app/modules/payments/otp.server";

describe("Cash on Delivery code prompt", () => {
  it("never gives the code to the buyer surface, also not in test mode on a development store", () => {
    const code = "482913";
    for (const delivery of [
      { mode: "test" as const, code },
      { mode: "sms" as const, provider: "msg91" },
    ]) {
      const prompt = codOtpPrompt(delivery, "+91 ******3210");
      expect(JSON.stringify(prompt)).not.toContain(code);
      expect(prompt.otp).toEqual({
        required: true,
        sent_to: "+91 ******3210",
        expires_in_minutes: 10,
      });
      expect(prompt.next_step).toMatch(/confirm_checkout/);
      expect(prompt.next_step).toMatch(/Never guess/);
    }
  });

  it("tells a development store tester where the code is", () => {
    expect(
      codOtpPrompt({ mode: "test", code: "111111" }, "x").next_step,
    ).toMatch(/Shopify admin/);
  });
});

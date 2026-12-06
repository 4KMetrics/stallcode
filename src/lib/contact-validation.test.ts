import { describe, expect, it } from "vitest";
import {
  CONTACT_VALIDATION_CLIENT_SCRIPT,
  validateContactBlock,
} from "./contact-validation";

describe("validateContactBlock", () => {
  it("normalizes one valid contact for server and editor callers", () => {
    expect(validateContactBlock({
      type: "contact",
      name: "  Jordan Rivera  ",
      phone: "  +1 (425) 555-0123  ",
      email: " ",
      website: " https://example.com/contact ",
    })).toEqual({
      ok: true,
      block: {
        type: "contact",
        name: "Jordan Rivera",
        phone: "+1 (425) 555-0123",
        website: "https://example.com/contact",
      },
    });
  });

  it.each([
    [{ type: "contact", name: "", phone: "4255550123" }, "name"],
    [{ type: "contact", name: "Jordan" }, "phone"],
    [{ type: "contact", name: "Jordan", phone: "123456" }, "phone"],
    [{ type: "contact", name: "Jordan", email: "jordan @" }, "email"],
    [{ type: "contact", name: "Jordan", website: "example.com" }, "website"],
  ])("identifies the first invalid editor field", (payload, field) => {
    expect(validateContactBlock(payload)).toMatchObject({ ok: false, field });
  });

  it("ships the same function to browsers without runtime code evaluation", () => {
    expect(CONTACT_VALIDATION_CLIENT_SCRIPT).toContain("StallCodeContactValidation");
    expect(CONTACT_VALIDATION_CLIENT_SCRIPT).not.toMatch(/\beval\b|new Function/);
    expect(CONTACT_VALIDATION_CLIENT_SCRIPT).toContain(validateContactBlock.toString());
  });
});

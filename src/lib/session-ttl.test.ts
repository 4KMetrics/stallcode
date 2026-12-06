import { describe, it, expect } from "vitest";
import { createSession, verifySession, VERIFIED_SESSION_TTL_MS } from "./auth";

describe("verified session TTL (spec §2)", () => {
  it("is 180 days", () => {
    expect(VERIFIED_SESSION_TTL_MS).toBe(180 * 24 * 60 * 60 * 1000);
  });

  it("a minted verified session carries the 180-day expiry", async () => {
    const cookie = await createSession("u1", 0, "secret", VERIFIED_SESSION_TTL_MS, "verified");
    const s = await verifySession(cookie, "secret");
    expect(s).not.toBeNull();
    const expiry = Number(cookie.split(".")[2]);
    expect(expiry - Date.now()).toBeGreaterThan(179 * 24 * 60 * 60 * 1000);
    expect(expiry - Date.now()).toBeLessThanOrEqual(180 * 24 * 60 * 60 * 1000);
  });
});

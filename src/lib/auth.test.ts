import { describe, it, expect } from "vitest";
import { generateMagicToken, hashToken, createSession, verifySession, hmac } from "./auth";

describe("hashToken", () => {
  it("is deterministic and hex-encoded (64 chars)", async () => {
    const a = await hashToken("abc");
    const b = await hashToken("abc");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("generateMagicToken", () => {
  it("returns a 64-hex-char random token, unique per call", () => {
    const t = generateMagicToken();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(generateMagicToken()).not.toBe(t);
  });
});

describe("session cookie", () => {
  const secret = "test-hmac-secret-do-not-use-in-prod";

  it("round-trips a valid session, carrying the epoch and defaulting to verified", async () => {
    const cookie = await createSession("user-123", 4, secret, 3600_000);
    expect(await verifySession(cookie, secret)).toEqual({ userId: "user-123", epoch: 4, kind: "verified" });
  });

  it("round-trips a provisional session, carrying its kind", async () => {
    const cookie = await createSession("user-123", 2, secret, 3600_000, "provisional");
    expect(await verifySession(cookie, secret)).toEqual({ userId: "user-123", epoch: 2, kind: "provisional" });
  });

  it("resolves a legacy 4-part (pre-kind) cookie as verified", async () => {
    // Cookies minted before the verified/provisional split had no kind field. They must
    // keep resolving (as verified, session_epoch semantics) so existing users stay in.
    const expiry = Date.now() + 3600_000;
    const payload = `user-123.7.${expiry}`;
    const legacy = `${payload}.${await hmac(payload, secret)}`;
    expect(await verifySession(legacy, secret)).toEqual({ userId: "user-123", epoch: 7, kind: "verified" });
  });

  it("rejects a cookie with a tampered kind (re-signing required)", async () => {
    const cookie = await createSession("user-123", 0, secret, 3600_000, "provisional");
    const tampered = cookie.replace(".provisional.", ".verified.");
    expect(await verifySession(tampered, secret)).toBeNull();
  });

  it("rejects a tampered cookie", async () => {
    const cookie = await createSession("user-123", 0, secret, 3600_000);
    const tampered = cookie.replace("user-123", "user-999");
    expect(await verifySession(tampered, secret)).toBeNull();
  });

  it("rejects a cookie with a tampered epoch (re-signing required)", async () => {
    const cookie = await createSession("user-123", 0, secret, 3600_000);
    const tampered = cookie.replace(/^(user-123)\.0\./, "$1.9.");
    expect(await verifySession(tampered, secret)).toBeNull();
  });

  it("rejects an expired cookie", async () => {
    const cookie = await createSession("user-123", 0, secret, -1);
    expect(await verifySession(cookie, secret)).toBeNull();
  });

  it("rejects a malformed cookie", async () => {
    expect(await verifySession("garbage", secret)).toBeNull();
  });

  it("rejects an old 3-part (pre-epoch) cookie format", async () => {
    expect(await verifySession("user-123.123456.deadbeef", secret)).toBeNull();
  });
});

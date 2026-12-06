import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { createSession, resolveSession, currentEpoch, currentProvisionalEpoch, bumpSessionEpoch, bumpProvisionalEpoch, hmac } from "../../src/lib/auth";

const SECRET = "test-hmac-secret-do-not-use-in-prod"; // matches vitest.config.ts binding
const TTL = 3600_000;

async function seedUser(id: string) {
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind(id, `${id}@x.co`, Date.now()).run();
}

describe("revocable sessions (epoch)", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM users"); });

  it("resolves a session stamped with the current epoch", async () => {
    await seedUser("u1");
    const cookie = await createSession("u1", await currentEpoch(env, "u1"), SECRET, TTL);
    expect(await resolveSession(env, cookie)).toEqual({ userId: "u1" });
  });

  it("evicts a session minted before a proof-of-possession bump", async () => {
    // This is the pre-emption defense: an attacker's provisional instant session
    // (epoch 0) must die the moment the real owner proves mailbox possession.
    await seedUser("u1");
    const provisional = await createSession("u1", await currentEpoch(env, "u1"), SECRET, TTL); // epoch 0
    expect(await resolveSession(env, provisional)).not.toBeNull(); // valid before the bump

    const newEpoch = await bumpSessionEpoch(env, "u1"); // OTP/OAuth/claim proof
    expect(newEpoch).toBe(1);
    expect(await resolveSession(env, provisional)).toBeNull(); // attacker's session evicted

    const verified = await createSession("u1", newEpoch, SECRET, TTL); // owner's fresh session
    expect(await resolveSession(env, verified)).toEqual({ userId: "u1" }); // still valid
  });

  it("rejects a session for a user that no longer exists (e.g. after GDPR delete)", async () => {
    await seedUser("u1");
    const cookie = await createSession("u1", 0, SECRET, TTL);
    await env.DB.exec("DELETE FROM users");
    expect(await resolveSession(env, cookie)).toBeNull();
  });
});

describe("split epochs (verified vs provisional)", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM users"); });

  it("keeps a verified session on device A alive when device B signs in (provisional bump only)", async () => {
    // The whole point of #88: a fresh verified sign-in elsewhere must NOT log you out.
    await seedUser("u1");
    const deviceA = await createSession("u1", await currentEpoch(env, "u1"), SECRET, TTL, "verified");
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" });

    await bumpProvisionalEpoch(env, "u1"); // device B's OTP/OAuth/claim sign-in
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" }); // A survives
  });

  it("evicts a provisional (post-checkout) session on the first verified sign-in", async () => {
    await seedUser("u1");
    const provisional = await createSession("u1", await currentProvisionalEpoch(env, "u1"), SECRET, TTL, "provisional");
    expect(await resolveSession(env, provisional)).toEqual({ userId: "u1" }); // valid pre-bump

    await bumpProvisionalEpoch(env, "u1"); // any verified sign-in
    expect(await resolveSession(env, provisional)).toBeNull(); // self-asserted session evicted
  });

  it("logout-everywhere (session_epoch bump) kills BOTH verified and provisional sessions", async () => {
    await seedUser("u1");
    const verified = await createSession("u1", await currentEpoch(env, "u1"), SECRET, TTL, "verified");
    const provisional = await createSession("u1", await currentProvisionalEpoch(env, "u1"), SECRET, TTL, "provisional");
    expect(await resolveSession(env, verified)).not.toBeNull();
    expect(await resolveSession(env, provisional)).not.toBeNull();

    await bumpSessionEpoch(env, "u1"); // account-compromise / full logout
    expect(await resolveSession(env, verified)).toBeNull();
    expect(await resolveSession(env, provisional)).toBeNull();
  });

  it("still resolves a legacy 4-part cookie (as verified) so existing users stay signed in", async () => {
    await seedUser("u1");
    const expiry = Date.now() + TTL;
    const payload = `u1.0.${expiry}`; // pre-split format, no kind field
    const legacy = `${payload}.${await hmac(payload, SECRET)}`;
    expect(await resolveSession(env, legacy)).toEqual({ userId: "u1" });

    // And logout-everywhere (session_epoch bump) still evicts it.
    await bumpSessionEpoch(env, "u1");
    expect(await resolveSession(env, legacy)).toBeNull();
  });
});

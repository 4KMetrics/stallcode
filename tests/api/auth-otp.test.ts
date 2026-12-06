import { beforeEach, describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:test";

vi.mock("../../src/lib/otp", () => ({
  requestOtp: vi.fn(async () => {}),
  verifyOtp: vi.fn(async (_e: any, email: string, code: string) =>
    email === "jordan@example.com" && code === "123456" ? { userId: "u1" } : null
  ),
}));
vi.mock("../../src/lib/telemetry", () => ({ emit: vi.fn() }));

// Routes read the global `cloudflare:workers` env (Astro v6), which in tests is
// the Miniflare-bound env (SESSION_HMAC_SECRET + KV are set in vitest.config.ts /
// miniflare bindings). Handlers are typed as APIRoute, so test contexts only pass
// { request }.
import { POST as send } from "../../src/pages/api/auth/otp/send";
import { POST as verify } from "../../src/pages/api/auth/otp/verify";
import { createSession, currentEpoch, hashToken, resolveSession } from "../../src/lib/auth";
import { requestOtp } from "../../src/lib/otp";
import { emit } from "../../src/lib/telemetry";

// verifyOtp is mocked to owner u1; the route looks the account up before it counts a try.
beforeEach(async () => {
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
    .bind("u1", "jordan@example.com", Date.now()).run();
});

// The send budget lives in D1's rate_limits (3 per email per 15 min).
const seedSends = (key: string, count: number) =>
  env.DB.prepare("INSERT OR REPLACE INTO rate_limits (key,count,expires_at) VALUES (?,?,?)")
    .bind(key, count, Date.now() + 900_000).run();
const sendsUsed = async (key: string) =>
  (await env.DB.prepare("SELECT count FROM rate_limits WHERE key=?").bind(key).first<{ count: number }>())?.count;

const ctx = (body: any) =>
  ({
    request: new Request("https://stallco.de/x", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  }) as any;

describe("otp routes", () => {
  beforeEach(() => {
    vi.mocked(requestOtp).mockReset().mockResolvedValue(undefined);
    vi.mocked(emit).mockClear();
  });

  it("send returns the same ok response for unknown and malformed emails", async () => {
    for (const email of ["whoever@example.com", "not-an-email"]) {
      const res = await send(ctx({ email }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect(requestOtp).not.toHaveBeenCalled();
  });

  it("keeps a rate-limited known email indistinguishable from a successful send", async () => {
    const email = "otp-limited@example.com";
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("otp-limited", email, Date.now()).run();
    const key = `otp_send:${await hashToken(email)}`;
    await seedSends(key, 3);

    const res = await send(ctx({ email }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(requestOtp).not.toHaveBeenCalled();
  });

  it("keeps the generic response, restores the send budget, and emits when delivery fails", async () => {
    const email = "otp-failure@example.com";
    const unknown = await send(ctx({ email: "unknown-during-failure@example.com" }));
    const unknownResult = { status: unknown.status, body: await unknown.json() };
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("otp-failure", email, Date.now()).run();
    const key = `otp_send:${await hashToken(email)}`;
    await seedSends(key, 1);
    vi.mocked(requestOtp).mockRejectedValueOnce(new Error("resend outage"));

    const res = await send(ctx({ email }));

    expect({ status: res.status, body: await res.json() }).toEqual(unknownResult);
    expect(await sendsUsed(key)).toBe(1);
    expect(emit).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith(
      env,
      undefined,
      expect.objectContaining({
        event_type: "otp_send_error",
        outcome: "failed",
        rate_limit_rollback: "restored",
      }),
    );
    expect(JSON.stringify(vi.mocked(emit).mock.lastCall?.[2])).not.toContain(email);
  });

  it("still emits and returns the generic response when budget rollback fails", async () => {
    const email = "otp-rollback-failure@example.com";
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("otp-rollback-failure", email, Date.now()).run();
    const key = `otp_send:${await hashToken(email)}`;
    await seedSends(key, 1);
    const realPrepare = env.DB.prepare.bind(env.DB);
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) =>
      sql.startsWith("UPDATE rate_limits")
        ? ({ bind: () => ({ run: () => Promise.reject(new Error("D1 unavailable")) }) } as unknown as D1PreparedStatement)
        : realPrepare(sql));
    vi.mocked(requestOtp).mockRejectedValueOnce(new Error("resend outage"));

    try {
      const res = await send(ctx({ email }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      prepare.mockRestore();
    }
    expect(emit).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith(
      env,
      undefined,
      expect.objectContaining({
        event_type: "otp_send_error",
        outcome: "failed",
        rate_limit_rollback: "failed",
      }),
    );
  });

  it("verify mints a session on the correct code", async () => {
    const res = await verify(ctx({ email: "jordan@example.com", code: "123456" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie") ?? "").toMatch(/^__Host-session=u1\./);
  });

  it("verify's cookie satisfies the __Host- prefix preconditions (Secure, Path=/, no Domain)", async () => {
    // The __Host- prefix is only honored by browsers when the cookie is Secure,
    // Path=/, and has NO Domain — those together are what block a sibling *.4km.ai
    // host from planting a shadow session cookie. Assert all three so a future edit
    // to the Set-Cookie string can't silently break the prefix's guarantee.
    const res = await verify(ctx({ email: "jordan@example.com", code: "123456" }));
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-session=/);
    expect(setCookie).toMatch(/;\s*Secure/i);
    expect(setCookie).toMatch(/;\s*Path=\//i);
    expect(setCookie).not.toMatch(/;\s*Domain=/i);
  });

  it("verify rejects a wrong code", async () => {
    const res = await verify(ctx({ email: "jordan@example.com", code: "000000" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("verify for an unknown email writes no counter row (a flood of random emails must not spend D1 writes)", async () => {
    const res = await verify(ctx({ email: "nobody@example.com", code: "000000" }));
    expect(res.status).toBe(400);
    const row = await env.DB.prepare("SELECT 1 FROM rate_limits WHERE key=?")
      .bind(`otp_verify:${await hashToken("nobody@example.com")}`).first();
    expect(row).toBeNull();
  });

  it("verify throttles brute-force after 10 attempts per email (429)", async () => {
    const email = "brute@example.com"; // its own account so the counter is isolated
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("u-brute", email, Date.now()).run();
    for (let i = 0; i < 10; i++) {
      const res = await verify(ctx({ email, code: "000000" }));
      expect(res.status).toBe(400); // wrong code, but under the cap
    }
    const blocked = await verify(ctx({ email, code: "000000" }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("set-cookie")).toBeNull();
  });

  it("does not log out an already-signed-in device (verify no longer bumps session_epoch)", async () => {
    // #88 regression at the route level: signing in on device B must not evict device A.
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("u1", "jordan@example.com", Date.now()).run();
    const deviceA = await createSession("u1", await currentEpoch(env, "u1"), env.SESSION_HMAC_SECRET, 3600_000, "verified");
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" });

    const res = await verify(ctx({ email: "jordan@example.com", code: "123456" })); // device B
    expect(res.status).toBe(200);
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" }); // device A survives
  });

  it("stamps tos_accepted_at on verify and does not overwrite it on a second verify", async () => {
    // verifyOtp is mocked to owner u1; seed that row so the stamp lands + is readable.
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("u1", "jordan@example.com", Date.now()).run();
    await verify(ctx({ email: "jordan@example.com", code: "123456" }));
    const first = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE id=?")
      .bind("u1").first<{ tos_accepted_at: number | null }>();
    expect(first!.tos_accepted_at).toBeGreaterThan(0); // consent proven at sign-in

    // Pin a sentinel: a second successful verify must leave the original stamp intact.
    await env.DB.prepare("UPDATE users SET tos_accepted_at=? WHERE id=?").bind(1000, "u1").run();
    await verify(ctx({ email: "jordan@example.com", code: "123456" }));
    const second = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE id=?")
      .bind("u1").first<{ tos_accepted_at: number }>();
    expect(second!.tos_accepted_at).toBe(1000);
  });
});

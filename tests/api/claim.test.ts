import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { GET, POST } from "../../src/pages/api/claim";
import { hashToken, verifySession, createSession, currentEpoch, resolveSession } from "../../src/lib/auth";

const TOKEN = "a".repeat(64);

async function seedToken(token: string, userId: string, expiresAt: number) {
  const hash = await hashToken(token);
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind(userId, "j@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO magic_link_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES (?,?,?,?,?)"
  ).bind(hash, userId, "claim_handoff", expiresAt, now).run();
}

function getReq(token: string) {
  return { url: new URL(`https://stallco.de/api/claim?token=${token}`) } as any;
}
function postReq(token: string) {
  return {
    request: new Request("https://stallco.de/api/claim", {
      method: "POST",
      body: new URLSearchParams({ token }),
    }),
  } as any;
}

describe("/api/claim (magic-link sign-in)", () => {
  beforeEach(async () => {
    for (const t of ["magic_link_tokens", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("GET is inert: renders a POST form, mints no session, and does NOT consume the token", async () => {
    await seedToken(TOKEN, "u1", Date.now() + 3600_000);
    const res = await GET(getReq(TOKEN));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain(`method="post"`);
    expect(html).toContain(TOKEN); // embedded for the POST
    // Brand shell present — this is a paying vendor's first screen; a naked
    // browser-default page here is a regression (founder-reported 2026-07-06).
    expect(html).toContain(`class="card"`);
    expect(html).toContain("StallCode");
    // Scanner prefetch (GET) must not consume the token.
    const left = await env.DB.prepare("SELECT COUNT(*) n FROM magic_link_tokens").first<{ n: number }>();
    expect(left?.n).toBe(1);
  });

  it("POST valid token -> 302 with a valid session cookie, and consumes the token", async () => {
    await seedToken(TOKEN, "u1", Date.now() + 3600_000);
    const res = await POST(postReq(TOKEN));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app");

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    const value = setCookie.match(/__Host-session=([^;]+)/)?.[1] ?? "";
    const session = await verifySession(value, env.SESSION_HMAC_SECRET);
    expect(session?.userId).toBe("u1");

    // Single-use: the row is deleted.
    const left = await env.DB.prepare("SELECT COUNT(*) n FROM magic_link_tokens").first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("POST reused token -> 400 (already consumed), no cookie", async () => {
    await seedToken(TOKEN, "u1", Date.now() + 3600_000);
    await POST(postReq(TOKEN));           // first use consumes it
    const res = await POST(postReq(TOKEN)); // replay
    expect(res.status).toBe(400);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("POST expired token -> 400, mints no session", async () => {
    await seedToken(TOKEN, "u1", Date.now() - 1000);
    const res = await POST(postReq(TOKEN));
    expect(res.status).toBe(400);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("POST garbage token -> 400", async () => {
    const res = await POST(postReq("not-a-real-token"));
    expect(res.status).toBe(400);
  });

  it("does not log out an already-signed-in device (claim no longer bumps session_epoch)", async () => {
    // #88 at the route level: a magic-link sign-in on device B must not evict device A.
    await seedToken(TOKEN, "u1", Date.now() + 3600_000); // also seeds the u1 user row
    const deviceA = await createSession("u1", await currentEpoch(env, "u1"), env.SESSION_HMAC_SECRET, 3600_000, "verified");
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" });

    const res = await POST(postReq(TOKEN)); // device B
    expect(res.status).toBe(302);
    expect(await resolveSession(env, deviceA)).toEqual({ userId: "u1" }); // device A survives
  });

  it("stamps tos_accepted_at on first sign-in and does not overwrite it on a later sign-in", async () => {
    const T2 = "b".repeat(64);
    await seedToken(TOKEN, "u1", Date.now() + 3600_000);
    await POST(postReq(TOKEN));
    const first = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE id=?")
      .bind("u1").first<{ tos_accepted_at: number | null }>();
    expect(first!.tos_accepted_at).toBeGreaterThan(0); // consent proven at sign-in

    // Pin a sentinel: a second successful sign-in must leave the original stamp intact.
    await env.DB.prepare("UPDATE users SET tos_accepted_at=? WHERE id=?").bind(1000, "u1").run();
    await seedToken(T2, "u1", Date.now() + 3600_000);
    await POST(postReq(T2));
    const second = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE id=?")
      .bind("u1").first<{ tos_accepted_at: number }>();
    expect(second!.tos_accepted_at).toBe(1000);
  });
});

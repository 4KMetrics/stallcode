import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { GET, POST } from "../../src/pages/api/unsubscribe";
import { hmac } from "../../src/lib/auth";

const SECRET = "test-hmac-secret-do-not-use-in-prod";
function ctx(u: string, sig: string) {
  return { url: new URL(`https://stallco.de/api/unsubscribe?u=${u}&sig=${sig}`) } as any;
}
function postCtx(u: string, sig: string, body: Record<string, string> = {}) {
  const url = new URL(`https://stallco.de/api/unsubscribe?u=${u}&sig=${sig}`);
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  return { url, request } as any;
}
async function optOut(id: string): Promise<number | undefined> {
  return (await env.DB.prepare("SELECT email_opt_out FROM users WHERE id=?").bind(id).first<{ email_opt_out: number }>())?.email_opt_out;
}

describe("GET /api/unsubscribe", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await env.DB.prepare("INSERT INTO users (id,email,email_opt_out,created_at) VALUES (?,?,?,?)").bind("u1", "j@x.co", 0, Date.now()).run();
  });

  it("valid GET renders confirmation without changing the opt-out flag", async () => {
    const sig = await hmac("u1", SECRET);
    const res = await GET(ctx("u1", sig));
    expect(res.status).toBe(200);
    expect(await optOut("u1")).toBe(0);
    const body = await res.text();
    expect(body).toContain('method="post"');
    expect(body).toContain(`/api/unsubscribe?u=u1&amp;sig=${sig}`);
    expect(body).toContain(">Unsubscribe</button>");

    await env.DB.prepare("UPDATE users SET email_opt_out=1 WHERE id='u1'").run();
    expect((await GET(ctx("u1", sig))).status).toBe(200);
    expect(await optOut("u1")).toBe(1);
  });

  it("5d: wrong signature is rejected (403) and leaves the flag unchanged", async () => {
    const res = await GET(ctx("u1", "deadbeef"));
    expect(res.status).toBe(403);
    const row = await env.DB.prepare("SELECT email_opt_out FROM users WHERE id='u1'").first<{ email_opt_out: number }>();
    expect(row?.email_opt_out).toBe(0);
  });

  it("RFC 8058 one-click POST opts the user out (email_opt_out=1)", async () => {
    const sig = await hmac("u1", SECRET);
    const requestCtx = postCtx("u1", sig, { "List-Unsubscribe": "One-Click" });
    expect(requestCtx.request.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    const res = await POST(requestCtx);
    expect(res.status).toBe(200);
    expect(await optOut("u1")).toBe(1);
  });

  it("Resubscribe POST opts the user back in (email_opt_out=0)", async () => {
    await env.DB.prepare("UPDATE users SET email_opt_out=1 WHERE id='u1'").run();
    const sig = await hmac("u1", SECRET);
    const res = await POST(postCtx("u1", sig, { action: "resubscribe" }));
    expect(res.status).toBe(200);
    expect(await optOut("u1")).toBe(0);
  });

  it("wrong signature on POST is rejected (403) and changes nothing", async () => {
    await env.DB.prepare("UPDATE users SET email_opt_out=1 WHERE id='u1'").run();
    const res = await POST(postCtx("u1", "deadbeef", { action: "resubscribe" }));
    expect(res.status).toBe(403);
    expect(await optOut("u1")).toBe(1);
  });
});

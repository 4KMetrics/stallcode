import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { GET } from "../../src/pages/api/theme-suggest";
import { createSession } from "../../src/lib/auth";

const SECRET = "test-hmac-secret-do-not-use-in-prod"; // matches the test env SESSION_HMAC_SECRET

function ctx(cookie: string, query = "") {
  const request = new Request(`https://stallco.de/api/theme-suggest${query}`, {
    headers: { cookie: `__Host-session=${cookie}` },
  });
  return { request } as any;
}

async function seedPage(id: string, userId: string, slug: string) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(id, userId, slug, slug, "", "active", now + 1e10, now, now).run();
}

async function addLink(id: string, pageId: string, position: number, payload: unknown) {
  await env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)")
    .bind(id, pageId, "link", position, JSON.stringify(payload), Date.now()).run();
}

afterEach(() => vi.unstubAllGlobals());

describe("GET /api/theme-suggest", () => {
  let cookie: string;
  beforeEach(async () => {
    for (const t of ["link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", Date.now()).run();
    await seedPage("p1", "u1", "jordan");
    cookie = await createSession("u1", 0, SECRET, 60_000, "verified");
  });

  it("rejects an unauthenticated request (401)", async () => {
    const res = await GET(ctx("garbage"));
    expect(res.status).toBe(401);
  });

  it("no website link → found:false with the no_website reason, no fetch fired", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await addLink("lb1", "p1", 0, { type: "venmo", handle: "j" });
    const res = await GET(ctx(cookie));
    const j = await res.json() as { found: boolean; reason?: string };
    expect(res.status).toBe(200);
    expect(j.found).toBe(false);
    expect(j.reason).toBe("no_website");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("website with a confident palette → found:true with the accent", async () => {
    await addLink("lb1", "p1", 0, { title: "Shop", url: "https://janes.example" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `<meta name="theme-color" content="#b05c2e"><style>.a{color:#b05c2e}</style>`,
      { status: 200, headers: { "content-type": "text/html" } }
    )));
    const res = await GET(ctx(cookie));
    const j = await res.json() as { found: boolean; accent?: string };
    expect(j.found).toBe(true);
    expect(j.accent).toBe("#b05c2e");
  });

  it("an all-grey site → found:false (no confident palette)", async () => {
    await addLink("lb1", "p1", 0, { title: "Shop", url: "https://grey.example" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `<style>a{color:#777777}b{color:#888888}</style>`,
      { status: 200, headers: { "content-type": "text/html" } }
    )));
    const res = await GET(ctx(cookie));
    const j = await res.json() as { found: boolean; reason?: string };
    expect(j.found).toBe(false);
    expect(j.reason).toBe("no_confident_palette");
  });
});

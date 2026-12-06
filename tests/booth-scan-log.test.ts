import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { GET } from "../src/pages/[slug]";
import { kvPageKey } from "../src/lib/render";

function ctx(slug: string) {
  const ec = createExecutionContext();
  return { obj: { params: { slug }, request: new Request("https://stallco.de/" + slug, { headers: { "user-agent": "iPhone" } }), locals: { cfContext: ec } } as any, ec };
}

describe("booth route logs a scan", () => {
  beforeEach(async () => {
    for (const t of ["scan_events", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1","j@x.co",now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1","u1","jordan","active",now+1e10,now,now).run();
    await env.KV.put(kvPageKey("jordan"), "<!DOCTYPE html><html><body>Jordan</body></html>");
  });
  it("records a scan_events row for a served page", async () => {
    const { obj, ec } = ctx("jordan");
    const res = await GET(obj);
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ec);
    const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM scan_events WHERE page_id='p1'").first<{ c: number }>();
    expect(c?.c).toBe(1);
  });
  it("does not log for an unknown slug", async () => {
    const { obj, ec } = ctx("nobody");
    await GET(obj);
    await waitOnExecutionContext(ec);
    const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM scan_events").first<{ c: number }>();
    expect(c?.c).toBe(0);
  });
});

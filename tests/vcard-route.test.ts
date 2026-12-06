import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

type RouteModule = {
  GET(context: unknown): Promise<Response>;
};

async function loadGet(): Promise<RouteModule["GET"]> {
  const route = await vi.importActual<RouteModule>("../src/pages/[slug].vcf").catch(() => null);
  expect(route?.GET).toBeTypeOf("function");
  return route!.GET;
}

function ctx(slug: string) {
  return {
    params: { slug },
    request: new Request(`https://stallco.de/${encodeURIComponent(slug)}.vcf`),
    locals: {},
  } as any;
}

async function seedBooth(options: {
  slug?: string;
  status?: string;
  name?: string;
  payload?: string | null;
} = {}) {
  const now = Date.now();
  const slug = options.slug ?? "jordan";
  await env.DB.prepare(
    "INSERT INTO users (id,email,created_at) VALUES (?,?,?)",
  ).bind("user-card", "private-login@example.com", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).bind(
    "page-card",
    "user-card",
    slug,
    options.name ?? "Jordan's Flowers",
    "",
    options.status ?? "active",
    now + 1e10,
    now,
    now,
  ).run();
  if (options.payload !== null) {
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)",
    ).bind(
      "contact-card",
      "page-card",
      "contact",
      0,
      options.payload ?? JSON.stringify({
        type: "contact",
        name: "Jordan Rivera",
        phone: "+1 (425) 555-0123",
      }),
      now,
    ).run();
  }
}

describe("GET /[slug].vcf", () => {
  beforeEach(async () => {
    for (const table of ["link_blocks", "booth_pages", "users"]) {
      await env.DB.exec(`DELETE FROM ${table}`);
    }
  });

  it("normalizes the slug and serves an active booth as a private attachment", async () => {
    await seedBooth();
    const GET = await loadGet();
    const response = await GET(ctx("JORDAN"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/vcard; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="jordan.vcf"');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, noarchive");
    expect(await response.text()).toBe(
      "BEGIN:VCARD\r\n"
      + "VERSION:3.0\r\n"
      + "N:Jordan Rivera;;;;\r\n"
      + "FN:Jordan Rivera\r\n"
      + "ORG:Jordan's Flowers\r\n"
      + "TEL;TYPE=CELL:+1 (425) 555-0123\r\n"
      + "END:VCARD\r\n",
    );
  });

  it("serves read-only booths with all explicitly supplied contact fields", async () => {
    await seedBooth({
      status: "read_only",
      payload: JSON.stringify({
        type: "contact",
        name: "Jordan Rivera",
        phone: "425-555-0123",
        email: "public@example.com",
        website: "https://example.com/contact",
      }),
    });
    const GET = await loadGet();
    const response = await GET(ctx("jordan"));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("TEL;TYPE=CELL:425-555-0123\r\n");
    expect(body).toContain("EMAIL;TYPE=INTERNET:public@example.com\r\n");
    expect(body).toContain("URL:https://example.com/contact\r\n");
  });

  it("does not infer the owner's login email when the contact omits email", async () => {
    await seedBooth();
    const GET = await loadGet();
    const body = await (await GET(ctx("jordan"))).text();

    expect(body).not.toContain("private-login@example.com");
    expect(body).not.toContain("EMAIL;TYPE=INTERNET");
  });

  it.each([
    ["missing booth", async () => {}],
    ["archived booth", async () => seedBooth({ status: "archived" })],
    ["missing contact", async () => seedBooth({ payload: null })],
    ["malformed contact JSON", async () => seedBooth({ payload: "{" })],
    ["contact rejected by the shared validator", async () => seedBooth({
      payload: JSON.stringify({ type: "contact", name: "Jordan Rivera" }),
    })],
  ])("returns the same closed 404 for a %s", async (_label, arrange) => {
    await arrange();
    const GET = await loadGet();
    const response = await GET(ctx("jordan"));

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
    expect(response.headers.get("content-disposition")).toBeNull();
  });

  it("rejects an invalid or reserved normalized slug", async () => {
    const GET = await loadGet();

    for (const slug of ["../private", " API "]) {
      const response = await GET(ctx(slug));
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found");
    }
  });
});

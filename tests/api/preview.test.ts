import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../src/lib/render", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/render")>();
  return { ...actual, renderBoothHtml: vi.fn(actual.renderBoothHtml) };
});

import { POST } from "../../src/pages/api/preview";
import { renderBoothHtml } from "../../src/lib/render";

function ctx(body: unknown, raw = false) {
  const request = new Request("https://stallco.de/api/preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
  return { request } as any;
}

// The preview primitive: renders a draft snapshot through the REAL
// renderBoothHtml so the builder/confirm-modal preview is pixel-identical to
// what ships. Same esc()/CSP-by-construction safety as the public page.
describe("POST /api/preview", () => {
  beforeEach(() => {
    vi.mocked(renderBoothHtml).mockClear();
  });

  it("renders a snapshot with payments into the grouped layout", async () => {
    const res = await POST(ctx({
      name: "Grüße Bakery", tagline: "Small-batch",
      links: [
        { title: "Order", url: "https://gruessebakery.com/order" },
        { type: "venmo", handle: "gruesse" },
      ],
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Grüße Bakery");
    expect(html).toContain('<div class="paycard">');
    expect(html).toContain("pay-venmo");
    expect(html).toMatch(/<a class="link primary"/);
  });

  it("drops invalid links instead of failing the whole preview", async () => {
    const res = await POST(ctx({
      name: "X", tagline: "",
      links: [
        { title: "ok", url: "https://a.com" },
        { title: "bad", url: "javascript:alert(1)" },
        { type: "venmo", handle: "!" },
      ],
    }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(">ok</a>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("pay-venmo\"");
  });

  it("renders a valid Stripe link and drops invalid and test-mode siblings", async () => {
    const res = await POST(ctx({
      name: "X",
      links: [
        { type: "stripe", handle: "https://buy.stripe.com/live_good" },
        { type: "stripe", handle: "https://buy.stripe.com/test_mode" },
        { type: "stripe", handle: "https://example.com/test_bad" },
      ],
    }));
    const html = await res.text();
    expect(html).toContain("https://buy.stripe.com/live_good");
    expect(html).not.toContain("test_mode");
    expect(html).not.toContain("test_bad");
  });

  it("drops invalid contacts and keeps only the first valid contact", async () => {
    const res = await POST(ctx({
      name: "X",
      links: [
        { type: "contact", name: "", phone: "4255550123" },
        { type: "contact", name: "  First  ", email: "  first@example.com  " },
        { type: "contact", name: "Second", phone: "4255550199" },
      ],
    }));
    expect(res.status).toBe(200);
    expect(vi.mocked(renderBoothHtml).mock.lastCall?.[0].links).toEqual([
      { type: "contact", name: "First", email: "first@example.com" },
    ]);
    expect(vi.mocked(renderBoothHtml).mock.lastCall?.[1]).toEqual({
      syntheticPreview: true,
    });
    const html = await res.text();
    expect(html).toContain(
      '<div class="contact-row" aria-label="Save contact" aria-disabled="true">',
    );
    expect(html).not.toContain("preview.vcf");
    expect(html).not.toContain('<a class="contact-row"');
  });

  it("escapes hostile names (same boundary as the public page)", async () => {
    const res = await POST(ctx({ name: "<script>alert(1)</script>", tagline: "", links: [] }));
    const html = await res.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("applies validated theme values and ignores junk ones", async () => {
    const themed = await POST(ctx({ name: "X", tagline: "", links: [{ title: "a", url: "https://a.com" }], themeAccent: "#ff5722" }));
    expect(await themed.text()).toContain("--accent: #ff5722");
    const junk = await POST(ctx({ name: "X", tagline: "", links: [], themeAccent: "#fff;background:url(evil)" }));
    expect(await junk.text()).not.toContain("url(evil)");
  });

  it("400s junk bodies; truncates (never rejects) fields publish would accept", async () => {
    expect((await POST(ctx("not json", true))).status).toBe(400);
    expect((await POST(ctx({ name: 42, links: [] }))).status).toBe(400);
    // A 250-char name must NOT 400 — publish accepts it, and a preview that
    // errors where publish succeeds silently blanks the confirm modal.
    const long = await POST(ctx({ name: "N".repeat(250), tagline: "", links: [] }));
    expect(long.status).toBe(200);
    // Preview mirrors publish's real capacity (50), not an arbitrary 10.
    const many = Array.from({ length: 60 }, (_, i) => ({ title: `l${i}`, url: `https://a${i}.com` }));
    const res = await POST(ctx({ name: "X", tagline: "", links: many }));
    const html = await res.text();
    expect(html).toContain(">l30</a>");
    expect(html).not.toContain(">l55</a>");
  });

  it("415s non-JSON content types (cross-site form content spoofing)", async () => {
    const request = new Request("https://stallco.de/api/preview", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ name: "X", tagline: "", links: [] }),
    });
    expect((await POST({ request } as any)).status).toBe(415);
  });

  it("429s an IP past the hourly cap (fail-open on missing IP)", async () => {
    const { env } = await import("cloudflare:test");
    const { hashToken } = await import("../../src/lib/auth");
    await env.DB.prepare("INSERT INTO rate_limits (key,count,expires_at) VALUES (?,?,?)")
      .bind(`preview_rl:${await hashToken("9.9.9.9")}`, 600, Date.now() + 3600_000).run();
    const request = new Request("https://stallco.de/api/preview", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({ name: "X", tagline: "", links: [] }),
    });
    expect((await POST({ request } as any)).status).toBe(429);
  });
});

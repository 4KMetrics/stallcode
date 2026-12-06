import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { provisionFromCheckout } from "../src/lib/provision";
import { kvPageKey } from "../src/lib/render";

// Zero-click auto-theme: a provisioned booth with a website link in its
// snapshot is BORN in the vendor's colors; no link (or no palette) → default.
const BRAND_PAGE = `<meta name="theme-color" content="#b05c2e"><style>.a{color:#b05c2e}.b{color:#b05c2e}body{background:#ffffff}.c{background:#fff}.d{background:#ffffff}</style>`;

function seed(links: unknown[]) {
  const now = Date.now();
  return Promise.all([
    env.DB.prepare("INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)")
      .bind("jane", "tok-t", "cs_t", now + 86400000, now).run(),
    env.KV.put("handoff:tok-t", JSON.stringify({ name: "Jane", tagline: "", avatarUrl: null, links })),
  ]);
}

const session = { id: "cs_t", customerEmail: "jane@x.co", handoffToken: "tok-t", slug: "jane", subscriptionId: "sub_t", plan: "yearly" as const };

describe("provisioning auto-theme", () => {
  beforeEach(async () => {
    for (const t of ["purchases", "link_blocks", "booth_pages", "slug_reservations", "users", "paid_unfulfilled"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
  });
  afterEach(() => vi.unstubAllGlobals());

  it("booth is born in the vendor's website colors (accent + light ground)", async () => {
    await seed([{ title: "My shop", url: "https://janeshoney.example" }]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(BRAND_PAGE, { status: 200 })));
    const r = await provisionFromCheckout(env, session);
    expect(r.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT theme_accent, theme_bg FROM booth_pages WHERE slug='jane'")
      .first<{ theme_accent: string | null; theme_bg: string | null }>();
    expect(page?.theme_accent).toBe("#b05c2e");
    expect(page?.theme_bg).toBe("light");
    // The FIRST render already carries the theme — no flash of default.
    const blob = await env.KV.get(kvPageKey("jane"));
    expect(blob).toContain("#b05c2e");
  });

  it("no website link → default theme, provisioning unaffected", async () => {
    await seed([{ type: "venmo", handle: "jane" }]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await provisionFromCheckout(env, session);
    expect(r.outcome).toBe("provisioned");
    expect(fetchMock).not.toHaveBeenCalled();
    const page = await env.DB.prepare("SELECT theme_accent FROM booth_pages WHERE slug='jane'").first<{ theme_accent: string | null }>();
    expect(page?.theme_accent).toBe(null);
  });

  it("a hostile/slow site can never block provisioning", async () => {
    await seed([{ title: "Site", url: "https://down.example" }]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("timeout"); }));
    const r = await provisionFromCheckout(env, session);
    expect(r.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT theme_accent FROM booth_pages WHERE slug='jane'").first<{ theme_accent: string | null }>();
    expect(page?.theme_accent).toBe(null);
  });
});

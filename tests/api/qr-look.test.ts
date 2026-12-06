import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { encode as encodePng } from "fast-png";
import { POST, qrCacheKeysToDelete, QR_CACHE_DELETE_ALLOW } from "../../src/pages/api/qr-look";
import { GET as qrGET } from "../../src/pages/api/qr";
import { canonicalCacheKey } from "../../src/lib/edge-cache";
import { createSession } from "../../src/lib/auth";
import { ONESHOT_LOGO_PREFIX } from "../../src/lib/qr-logo";
import { lookQueryString } from "../../src/lib/qr-look";

const SECRET = "test-hmac-secret-do-not-use-in-prod"; // matches the test env SESSION_HMAC_SECRET

describe("lookQueryString", () => {
  it.each([
    [{ logoKey: "oneshot-pending/logo.png" }, "&logo_key=oneshot-pending%2Flogo.png"],
    [{ dark: "#1a2b4a", light: "#faf6ed" }, "&dark=%231a2b4a&light=%23faf6ed"],
    [{ style: "midnight" }, "&style=midnight"],
    [{}, ""],
  ])("formats one look mode", (input, expected) => {
    expect(lookQueryString(input)).toBe(expected);
  });

  it("uses logo before colors or style", () => {
    expect(lookQueryString({
      logoKey: "oneshot-pending/logo.png",
      dark: "#1a2b4a",
      light: "#faf6ed",
      style: "midnight",
    })).toBe("&logo_key=oneshot-pending%2Flogo.png");
  });

  it("uses a complete color pair before style", () => {
    expect(lookQueryString({ dark: "#1a2b4a", light: "#faf6ed", style: "midnight" }))
      .toBe("&dark=%231a2b4a&light=%23faf6ed");
  });

  it("ignores an incomplete color pair", () => {
    expect(lookQueryString({ dark: "#1a2b4a", style: "midnight" })).toBe("&style=midnight");
  });
});

function ctx(cookie: string, body: unknown, query = "") {
  const request = new Request(`https://stallco.de/api/qr-look${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `__Host-session=${cookie}` },
    body: JSON.stringify(body),
  });
  return { request, locals: { cfContext: { waitUntil() {} } } } as any;
}

async function seedPage(id: string, userId: string, slug: string, status = "active") {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(id, userId, slug, slug, "", status, now + 1e10, now, now).run();
}
async function lookOf(id: string) {
  return env.DB.prepare("SELECT qr_style, qr_dark, qr_light, qr_logo_key FROM booth_pages WHERE id=?").bind(id)
    .first<{ qr_style: string | null; qr_dark: string | null; qr_light: string | null; qr_logo_key: string | null }>();
}
function validPng(w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 30; data[i + 2] = 60; data[i + 3] = 255; }
  return encodePng({ width: w, height: h, data, channels: 4 });
}
async function seedLogo(bytes = validPng()): Promise<string> {
  const key = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
  await env.QR_ASSETS.put(key, bytes);
  return key;
}

// POST /api/qr-look — the dashboard's "Your look" save (plan-feat-look-step.md
// Task 5). Follows theme.ts's exact contract (auth/ownership/booth-scoping/active-
// only), but gates on the SAME founder-invariant look validator publish.ts uses
// instead of a simple accent/bg allowlist, and purges the QR cache instead of
// re-rendering the booth's KV blob (the QR look never touches booth HTML).
describe("POST /api/qr-look", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await seedPage("p1", "u1", "jordan");
  });

  it("rejects an unauthenticated request (401)", async () => {
    const res = await POST(ctx("garbage", { dark: "#000000", light: "#ffffff" }));
    expect(res.status).toBe(401);
  });

  it("saves a valid custom dark/light pair", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { dark: "#1a2b4a", light: "#faf6ed" }));
    expect(res.status).toBe(200);
    const row = await lookOf("p1");
    expect(row?.qr_dark).toBe("#1a2b4a");
    expect(row?.qr_light).toBe("#faf6ed");
    expect(row?.qr_logo_key).toBeNull();
  });

  it("refuses an unscannable custom pair (400) and writes nothing — founder invariant", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { dark: "#888888", light: "#999999" })); // < 4.5:1 contrast
    expect(res.status).toBe(400);
    const j = await res.json() as any;
    expect(j.error).toMatch(/contrast/i);
    const row = await lookOf("p1");
    expect(row?.qr_dark).toBeNull();
  });

  it("refuses inverted polarity (light ink on dark background) — founder invariant", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { dark: "#ffffff", light: "#000000" }));
    expect(res.status).toBe(400);
    const row = await lookOf("p1");
    expect(row?.qr_dark).toBeNull();
  });

  it("saves a valid logo_key and clears any prior color pair", async () => {
    const key = await seedLogo();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { logoKey: key }));
    expect(res.status).toBe(200);
    const row = await lookOf("p1");
    expect(row?.qr_logo_key).toBe(key);
    expect(row?.qr_dark).toBeNull();
  });

  it("refuses a logo_key outside the oneshot-pending/ namespace (400) — never touches R2", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { logoKey: "evil/../../secret.png" }));
    expect(res.status).toBe(400);
    const row = await lookOf("p1");
    expect(row?.qr_logo_key).toBeNull();
  });

  it("refuses a logo_key whose R2 object has expired/vanished (400) and writes nothing", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { logoKey: `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png` }));
    expect(res.status).toBe(400);
    const row = await lookOf("p1");
    expect(row?.qr_logo_key).toBeNull();
  });

  it("a logo_key wins over a simultaneously-supplied color pair (precedence, plain colors)", async () => {
    const key = await seedLogo();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { logoKey: key, dark: "#1a2b4a", light: "#faf6ed" }));
    expect(res.status).toBe(200);
    const row = await lookOf("p1");
    expect(row?.qr_logo_key).toBe(key);
    expect(row?.qr_dark).toBeNull(); // discarded, not stored alongside the logo
  });

  it("saving 'ink' (no fields) clears any previously-saved look", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    await POST(ctx(cookie, { dark: "#1a2b4a", light: "#faf6ed" }));
    const res = await POST(ctx(cookie, {}));
    expect(res.status).toBe(200);
    const row = await lookOf("p1");
    expect(row?.qr_dark).toBeNull();
    expect(row?.qr_light).toBeNull();
    expect(row?.qr_logo_key).toBeNull();
  });

  it("403s a frozen (read_only) page and writes nothing", async () => {
    await env.DB.prepare("UPDATE booth_pages SET status='read_only' WHERE id='p1'").run();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { dark: "#1a2b4a", light: "#faf6ed" }));
    expect(res.status).toBe(403);
    const row = await lookOf("p1");
    expect(row?.qr_dark).toBeNull();
  });

  it("400s malformed JSON", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const request = new Request("https://stallco.de/api/qr-look", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `__Host-session=${cookie}` },
      body: "{ not json",
    });
    const res = await POST({ request, locals: { cfContext: { waitUntil() {} } } } as any);
    expect(res.status).toBe(400);
  });
});

// Multi-booth: a crafted ?b must never save a look to a booth the caller doesn't own.
describe("POST /api/qr-look — booth scoping (?b)", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?),(?,?,?)")
      .bind("u1", "a@x.co", now, "u2", "b@x.co", now).run();
    await seedPage("p1", "u1", "alpha");
    await seedPage("p2", "u2", "bravo");
  });

  it("a foreign ?b= falls back to the caller's own default booth (no cross-account write)", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { dark: "#1a2b4a", light: "#faf6ed" }, "?b=p2"));
    expect(res.status).toBe(200);
    const own = await lookOf("p1");
    expect(own?.qr_dark).toBe("#1a2b4a"); // landed on the caller's own booth
    const foreign = await lookOf("p2");
    expect(foreign?.qr_dark).toBeNull(); // untouched
  });
});

// Cache purge on save (review fix): the zone-level purge_cache REST call couldn't
// reliably evict Worker-custom-keyed caches.default entries and Cache-Tag purging
// (which could) is Enterprise-only on this zone — replaced with a colo-local
// caches.default.delete() of the EXACT keys /api/qr's own default-path PUT would
// use, built via the real canonicalCacheKey (never a hand-built URL string, which
// is exactly the class of bug that shipped the first time: a hand-built string
// silently mismatches the sorted/allowlisted key and deletes nothing).
describe("POST /api/qr-look — cache purge on save", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM booth_pages"); await env.DB.exec("DELETE FROM users");
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await seedPage("p1", "u1", "jordan");
  });

  it("the delete keys are byte-identical (string equality) to what /api/qr's GET would PUT under", () => {
    // Every real /api/qr caller now resolves against the single canonical site.
    const deleteKeys = qrCacheKeysToDelete(env.PUBLIC_SITE_URL, "jordan");
    expect(deleteKeys).toHaveLength(3);

    const expectedQueries = [
      "slug=jordan&format=png&size=4",
      "slug=jordan&format=png&size=6&download=1",
      "slug=jordan&format=svg&download=1",
    ];
    for (let i = 0; i < deleteKeys.length; i++) {
      // Reconstruct the PUT-side key exactly the way /api/qr.ts's GET handler does
      // (canonicalCacheKey against a same-shaped incoming request), independently
      // of qrCacheKeysToDelete's own internals.
      const incoming = new URL(`${env.PUBLIC_SITE_URL}/api/qr?${expectedQueries[i]}`);
      const putKey = canonicalCacheKey(incoming, [...QR_CACHE_DELETE_ALLOW]);
      expect(deleteKeys[i].url).toBe(putKey.url);
    }
  });

  it("actually evicts a real cache entry warmed by GET /api/qr (end-to-end, not just string equality)", async () => {
    const warmUrl = new URL(`${env.PUBLIC_SITE_URL}/api/qr?slug=jordan&format=png&size=4`);
    const warm = await qrGET({ url: warmUrl, request: new Request(warmUrl), locals: { runtime: { env } } } as any);
    expect(warm.status).toBe(200);

    // Match via the SAME canonicalCacheKey /api/qr.ts's own PUT used — a raw
    // `new Request(warmUrl)` does NOT match (canonicalCacheKey sorts/allowlists
    // params into a different query-string order than what was typed).
    const [pngSize4Key] = qrCacheKeysToDelete(env.PUBLIC_SITE_URL, "jordan");
    const cached = await (caches as any).default.match(pngSize4Key);
    expect(cached).not.toBeUndefined(); // primed, under the real canonical key

    for (const key of qrCacheKeysToDelete(env.PUBLIC_SITE_URL, "jordan")) {
      await (caches as any).default.delete(key);
    }

    const afterDelete = await (caches as any).default.match(pngSize4Key);
    expect(afterDelete).toBeUndefined(); // actually gone, not just a same-shaped key
  });

  it("saves successfully even when the canonical-site purge finds nothing cached yet", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const request = new Request("https://stallco.de/api/qr-look", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `__Host-session=${cookie}` },
      body: JSON.stringify({ dark: "#1a2b4a", light: "#faf6ed" }),
    });
    const cfContext = createExecutionContext();
    const waited: Promise<unknown>[] = [];
    const res = await POST({ request, locals: { cfContext: { waitUntil: (p: Promise<unknown>) => waited.push(p) } } } as any);
    expect(res.status).toBe(200);
    await Promise.allSettled(waited);
    void cfContext;
  });
});

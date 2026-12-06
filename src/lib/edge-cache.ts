// Per-colo edge cache for the deterministic QR render routes.
//
// GET /api/qr and the /api/oneshot/qr preview recompute a full QR decode-verify
// plus PNG/PDF pixel rendering on every request — enough CPU to trip Workers
// limits (Cloudflare Error 1102). The output for a given URL is byte-identical
// until the next deploy, so we memoize whole responses in caches.default. Callers
// stay in charge of WHAT is cacheable (only deterministic, ungated 200s) and set
// their own Cache-Control; this module only owns the match/put mechanics.

// The Cache API keys on the request URL (+ method + Vary). Every deterministic
// input already lives in the query string, so the URL is a complete key. Tests
// (and any context without an ExecutionContext) pass no `request`, so fall back
// to a GET built from the URL.
export function cacheKey(url: URL, request?: Request): Request {
  return request ?? new Request(url);
}

// Canonical cache key: ONLY allowlisted params, sorted — a junk query param
// must never mint a fresh cache entry (docs/cost-bounds.md: the render routes'
// key space was attacker-bustable). Method rides through so the HEAD-probe
// short-circuit in cacheMatch keeps working.
export function canonicalCacheKey(url: URL, allow: readonly string[], request?: Request): Request {
  const u = new URL(url.origin + url.pathname);
  for (const k of [...allow].sort()) {
    const v = url.searchParams.get(k);
    if (v !== null) u.searchParams.set(k, v);
  }
  return new Request(u, request ? { method: request.method } : undefined);
}

// The size a QR is rendered at, in quarter-inch steps (the dashboard offers
// half-inch ones). Snapping is what makes `size` a bounded part of the cache
// key: unsnapped, 4.0001, 4.0002, … each minted a fresh entry and a full render.
export function snapSizeIn(raw: string | null): number {
  return Math.round(Number(raw ?? "4") * 4) / 4;
}

// The request URL as the cache should see it: `size` rewritten to the size
// actually rendered ("4", "4.0" and "4.01" are one entry) and dropped for SVG,
// which has no size.
export function sizeKeyedUrl(url: URL, format: string, renderSize: number): URL {
  const u = new URL(url);
  if (format === "svg") u.searchParams.delete("size");
  else u.searchParams.set("size", String(renderSize));
  return u;
}

// caches.default is a Workers extension. Astro pulls the DOM lib into scope, whose
// CacheStorage has no `.default`, so reach it through a narrow cast in one place.
const edgeCache = (): Cache => (caches as unknown as { default: Cache }).default;

export function cacheMatch(key: Request): Promise<Response | undefined> {
  // The Cache API only serves GET. A HEAD/OPTIONS probe (curl -I, monitors)
  // reaches here with the same URL — short-circuit rather than let it fall
  // through to a put that throws.
  if (key.method !== "GET") return Promise.resolve(undefined);
  return edgeCache().match(key);
}

// Store a clone so the response handed to the client is untouched. In prod the
// put rides waitUntil (zero added latency); without an ExecutionContext (tests)
// we await so the entry is durable before the caller returns.
export async function cachePut(key: Request, res: Response, ctx?: ExecutionContext): Promise<void> {
  // caches.default.put() throws TypeError on a non-GET request — a HEAD probe to
  // /api/qr was logging that on every hit (caught via Workers observability,
  // 2026-07-07). Non-GET is never cacheable; skip silently.
  if (key.method !== "GET") return;
  const put = edgeCache().put(key, res.clone());
  if (ctx?.waitUntil) ctx.waitUntil(put);
  else await put;
}

// Explicit invalidation for a specific key (qr-look.ts's look-save purge). This is
// PER-COLO ONLY — caches.default has no cross-colo purge API, and Cloudflare's
// zone-level purge_cache REST endpoint can't reliably reach Worker-custom-keyed
// caches.default entries (Cache-Tag purging would, but that's Enterprise-only and
// this zone isn't). Callers must treat this as best-effort, not a guarantee.
export function cacheDelete(key: Request): Promise<boolean> {
  if (key.method !== "GET") return Promise.resolve(false);
  return edgeCache().delete(key);
}

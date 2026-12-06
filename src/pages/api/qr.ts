import type { APIRoute } from "astro";
import { validateSlug, normalizeSlug } from "../../lib/slug";
import { targetUrl, generateQrSvg } from "../../lib/qr";
import { renderQrPng } from "../../lib/qr-png";
import { renderQrPdf, type ScanLabel } from "../../lib/qr-pdf";
import { qrMatrix } from "../../lib/qr-matrix";
import { moduleSizeOk, decodeMatchesStyle, decodeMatchesStyleWithLogo } from "../../lib/print-qa";
import { getStyle, customStyle, isValidQrColorPair, type QrStyle } from "../../lib/styles";
import { canonicalCacheKey, cacheMatch, cachePut, snapSizeIn, sizeKeyedUrl } from "../../lib/edge-cache";
import { ipLimited } from "../../lib/rate-limit";
import {
  validatePngLogo,
  isOneshotLogoKey,
  ONESHOT_LOGO_AREA,
  LogoBudgetError,
  type RgbaImage,
} from "../../lib/qr-logo";
import { env } from "cloudflare:workers";

const FORMATS = new Set(["png", "svg", "pdf"]);
const LABELS = new Set(["minimal", "framed", "arrow"]);

// Base64 a byte buffer in chunks (btoa on a 512KB string at once risks the call
// stack); used to inline the logo PNG into the SVG as a data URI.
function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

// Dynamic sizing replaces the old 2/4/6" presets: the dashboard now sends any
// inch value the vendor picks. Bound it — under 1" a QR won't scan, over 12"
// wastes a whole sheet — and let moduleSizeOk below reject anything too dense to
// print at the requested size. Default stays 4" so pre-existing links (email QR,
// old bookmarks) keep working unchanged.
const MIN_SIZE_IN = 1;
const MAX_SIZE_IN = 12;

// Don't let a gated/failure verdict stick in any cache: a re-attempted dense
// print must be re-evaluated on the very next request.
const noStore = (body: string, status: number) =>
  new Response(body, { status, headers: { "cache-control": "no-store" } });

// decodeMatchesStyle runs a full rasterize + jsQR decode — the single most expensive
// CPU step per request. The verdict for a (target, styleId) is deterministic, so
// memoize it for the isolate's lifetime.
// ponytail: clear-at-cap bounds memory; styles are a fixed ~11-entry set, so the key
// space is (distinct targets x styles) — swap for an LRU only if that ever grows large.
const DECODE_CAP = 512;
const decodeMemo = new Map<string, boolean>();
function decodeOk(target: string, styleId: string, style: QrStyle): boolean {
  const key = `${target}|${styleId}`;
  const hit = decodeMemo.get(key);
  if (hit !== undefined) return hit;
  const ok = decodeMatchesStyle(target, style);
  if (decodeMemo.size >= DECODE_CAP) decodeMemo.clear();
  decodeMemo.set(key, ok);
  return ok;
}

type BoothLook = { qr_style: string | null; qr_dark: string | null; qr_light: string | null; qr_logo_key: string | null };

export const GET: APIRoute = async ({ url, request, locals }) => {
  const slug = normalizeSlug(url.searchParams.get("slug") ?? "");
  const format = url.searchParams.get("format") ?? "png";
  const size = snapSizeIn(url.searchParams.get("size"));
  const label = (url.searchParams.get("label") ?? "minimal") as ScanLabel;
  // Only force a download (Content-Disposition: attachment) when explicitly asked.
  // The dashboard's inline <img src="/api/qr?..."> must NOT be an attachment:
  // Safari refuses to render an <img> whose response is attachment (shows the
  // broken-image icon), while Chromium renders it — that's the founder's dead QR
  // on Safari. Mirrors oneshot/qr.ts, which already gates disposition on `download`.
  const download = url.searchParams.get("download") === "1";

  if (!validateSlug(slug).ok) return new Response("invalid slug", { status: 400 });
  if (!FORMATS.has(format)) return new Response("invalid format", { status: 400 });
  if ((format === "png" || format === "pdf") && (!Number.isFinite(size) || size < MIN_SIZE_IN || size > MAX_SIZE_IN))
    return new Response("invalid size", { status: 400 });
  if (format === "pdf" && !LABELS.has(label))
    return new Response("invalid label", { status: 400 });
  if (!env.PUBLIC_SITE_URL) return new Response("server misconfigured", { status: 500 });

  const target = targetUrl(env.PUBLIC_SITE_URL, slug);

  const styleParam = url.searchParams.get("style");
  const darkParam = url.searchParams.get("dark");
  const lightParam = url.searchParams.get("light");
  const logoKeyParam = url.searchParams.get("logo_key");
  const hasQueryLook = styleParam !== null || darkParam !== null || lightParam !== null || logoKeyParam !== null;

  // preview=1 renders a small, screen-only PNG (dashboard/wizard tile thumbnails).
  // BLOCKER fix (train review, pre-Task-5): a preview must never be the paid
  // deliverable. Clamp preview renders to 2in (600px); renderSize is used for ALL
  // rendering below so the clamp cannot be bypassed.
  const preview = url.searchParams.get("preview") === "1" && format === "png" && !download;
  const renderSize = preview ? Math.min(size, 2) : size;

  // BOOTH HOT-PATH FIX (plan-feat-look-step.md Task 5, required from the Task 3
  // review): this used to read the booth's saved look from D1 BEFORE the cache
  // check on every request, so even a cache HIT paid a D1 read. Now that every
  // look (style/custom pair/logo) is decode-gated once at SAVE time (publish.ts /
  // the qr-look save endpoint) rather than per-request entitlement-checked, there
  // is nothing left that requires a mandatory per-request D1 read — cache FIRST.
  //
  // Chosen approach (of the two on the table): read D1 AFTER a cache miss, keyed
  // on a "default" cache entry that does NOT vary by the resolved look (since we
  // don't know it without reading D1) + purge that entry on look-save (mirrors
  // /api/theme's purge-on-save pattern; see qr-look.ts). The alternative — folding
  // the look into the cache key without a read — has no source for that key
  // without D1, so it collapses to the same "read after miss" shape anyway. A
  // request that supplies an EXPLICIT style/dark/light/logo_key query is already
  // fully deterministic from the URL alone (no DB dependency at all), so it keys
  // on those params directly, same as it always has.
  const cacheAllow = hasQueryLook
    ? ["slug", "format", "size", "label", "download", "preview", "style", "dark", "light", "logo_key"]
    : ["slug", "format", "size", "label", "download", "preview"];
  const key = canonicalCacheKey(sizeKeyedUrl(url, format, renderSize), cacheAllow, request);
  const hit = await cacheMatch(key);
  if (hit) return hit;

  // Cache MISS past this point. Resolve the look: the booth's SAVED columns are
  // the default when the caller doesn't ask for a specific look via query (the
  // common case — a printed/bookmarked plain QR url, or the vendor's real public
  // code); an explicit query always wins over the saved default.
  let boothLook: BoothLook | null = null;
  if (!hasQueryLook) {
    boothLook = await env.DB.prepare(
      "SELECT qr_style, qr_dark, qr_light, qr_logo_key FROM booth_pages WHERE slug=?"
    ).bind(slug).first<BoothLook>();
  }
  const fromRow = !hasQueryLook;
  const source = hasQueryLook
    ? { logoKey: logoKeyParam, dark: darkParam, light: lightParam, style: styleParam }
    : { logoKey: boothLook?.qr_logo_key ?? null, dark: boothLook?.qr_dark ?? null, light: boothLook?.qr_light ?? null, style: boothLook?.qr_style ?? null };

  // Unauthenticated CPU-heavy render: bound per IP once past the edge cache.
  // 300/hr keeps real dashboard browsing comfortable (docs/cost-bounds.md).
  if (await ipLimited(env, request, "qr_render", 300)) {
    return noStore("too many QR requests — try again soon", 429);
  }

  // Precedence: logo > custom pair > style_id > plain (mirrors oneshot/qr.ts). A
  // stored (fromRow) key that fails to resolve is the founder-invariant net (422,
  // "contact support"); an explicit-query key that fails degrades silently to the
  // next tier (low-stakes UI feedback — mirrors oneshot's preview behavior),
  // EXCEPT its shape must still be bounded to the oneshot-pending/ namespace.
  let logoImage: RgbaImage | undefined;
  let logoBytes: Uint8Array | undefined;
  const logoKeySource = source.logoKey && (fromRow || isOneshotLogoKey(source.logoKey)) ? source.logoKey : null;
  if (logoKeySource) {
    const obj = await env.QR_ASSETS.get(logoKeySource);
    if (obj) {
      const bytes = new Uint8Array(await obj.arrayBuffer());
      try {
        logoImage = validatePngLogo(bytes);
        logoBytes = bytes;
      } catch { /* stored/requested object isn't a valid PNG — treat as no logo below */ }
    }
  }
  if (logoKeySource && !logoImage && fromRow) {
    return noStore("This page's saved QR look could not be verified — contact support.", 422);
  }
  const wantsLogo = logoImage !== undefined;

  const wantsCustom = !wantsLogo && source.dark !== null && source.light !== null;

  let style: QrStyle;
  let styleId: string;
  let memoKey: string;
  if (wantsLogo) {
    style = getStyle("plain");
    styleId = "plain";
    memoKey = `logo:${logoKeySource}`;
  } else if (wantsCustom) {
    if (!isValidQrColorPair(source.dark, source.light)) {
      return fromRow
        ? noStore("This page's saved QR look could not be verified — contact support.", 422)
        : new Response(
            "Pick a dark/light color pair with at least 4.5:1 contrast and dark ink on a light background.",
            { status: 400 }
          );
    }
    style = customStyle(source.dark as string, source.light as string);
    styleId = "custom";
    memoKey = `custom:${source.dark}:${source.light}`;
  } else {
    styleId = source.style ?? "plain";
    style = getStyle(styleId);
    memoKey = styleId;
  }

  if (wantsLogo) {
    // A pixel decode of the logo-composited raster, not just the deterministic
    // margin math — LogoBudgetError (margin/protected refusal) counts as a
    // failure here too. ponytail: no memo cache for this path (far lower volume
    // than the base style path, mirrors oneshot/qr.ts); add one if it gets hot.
    let logoDecodeOk: boolean;
    try {
      logoDecodeOk = decodeMatchesStyleWithLogo(target, undefined, logoImage!, ONESHOT_LOGO_AREA);
    } catch {
      logoDecodeOk = false;
    }
    if (!logoDecodeOk) {
      return fromRow
        ? noStore("This page's saved QR look could not be verified — contact support.", 422)
        : noStore("qr failed decode validation", 500);
    }
  } else if (!decodeOk(target, memoKey, style)) {
    return fromRow
      ? noStore("This page's saved QR look could not be verified — contact support.", 422)
      : noStore("qr failed decode validation", 500);
  }
  if ((format === "png" || format === "pdf") && !moduleSizeOk(qrMatrix(target).size, renderSize, style.moduleShape)) {
    return noStore("qr too dense for this print size", 422);
  }

  const filenameBase = `qr-${slug}`;
  // attachment only for explicit downloads; inline (omitted) for <img> display —
  // Safari refuses to render an <img> whose response is an attachment. The cache
  // key is the full URL (incl. ?download=1), so inline and download variants
  // cache independently and can't cross-contaminate.
  const disposition = (fname: string): Record<string, string> =>
    download ? { "content-disposition": `attachment; filename="${fname}"` } : {};
  // Every deterministic render is cacheable now — the entitlement check that used
  // to force gated (paid-style) responses to skip the cache is gone (Task 5).
  // ponytail: saved-look renders cap at 1h staleness. Cloudflare's zone purge_cache
  // can't reliably evict Worker-custom-keyed caches.default entries, and Cache-Tag
  // purging (which could) is Enterprise-only on this zone — qr-look.ts's own
  // colo-local cache.default.delete() on save is best-effort, so this TTL is the
  // real staleness ceiling for a booth that has actually saved a custom look.
  // Plain renders (the common case — nothing on the row to go stale) keep 24h.
  const hasSavedLook = fromRow && !!(boothLook?.qr_style || boothLook?.qr_dark || boothLook?.qr_logo_key);
  const cc: Record<string, string> = { "cache-control": `public, max-age=${hasSavedLook ? 3600 : 86400}` };
  let res: Response;

  if (format === "svg") {
    const svg = wantsLogo
      ? await generateQrSvg(target, style, { pngDataUri: `data:image/png;base64,${bytesToBase64(logoBytes!)}`, areaFraction: ONESHOT_LOGO_AREA })
      : await generateQrSvg(target, style);
    res = new Response(svg, {
      status: 200,
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        ...disposition(`${filenameBase}.svg`),
        ...cc,
      },
    });
  } else if (format === "pdf") {
    const logo = wantsLogo ? { image: logoImage!, areaFraction: ONESHOT_LOGO_AREA } : undefined;
    const pdf = await renderQrPdf(target, { sizeInches: renderSize, label, style, logo });
    res = new Response(pdf as unknown as BodyInit, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        ...disposition(`${filenameBase}-${size}in.pdf`),
        ...cc,
      },
    });
  } else {
    // format === "png"
    const png = wantsLogo
      ? await renderQrPng(target, renderSize, style, { image: logoImage!, areaFraction: ONESHOT_LOGO_AREA })
      : await renderQrPng(target, renderSize, style);
    res = new Response(png as unknown as BodyInit, {
      status: 200,
      headers: {
        "content-type": "image/png",
        ...disposition(`${filenameBase}-${size}in.png`),
        ...cc,
      },
    });
  }

  await cachePut(key, res, locals.cfContext);
  return res;
};

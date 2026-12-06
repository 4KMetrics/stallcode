import type { APIRoute } from "astro";
import { isSafeLinkUrl } from "../../../lib/render";
import { generateQrSvg } from "../../../lib/qr";
import { renderQrPng } from "../../../lib/qr-png";
import { renderQrPdf, type ScanLabel } from "../../../lib/qr-pdf";
import { qrMatrix } from "../../../lib/qr-matrix";
import { moduleSizeOk, decodeMatchesStyle, decodeMatchesStyleWithLogo } from "../../../lib/print-qa";
import { getStyle, isFreeStyle, customStyle, isValidQrColorPair, type QrStyle } from "../../../lib/styles";
import { canonicalCacheKey, cacheMatch, cachePut, snapSizeIn, sizeKeyedUrl } from "../../../lib/edge-cache";
import { ipLimited } from "../../../lib/rate-limit";
import { validatePngLogo, isOneshotLogoKey, ONESHOT_LOGO_AREA, type RgbaImage } from "../../../lib/qr-logo";
import { env } from "cloudflare:workers";

// Base64 a byte buffer in chunks (btoa on a big string at once risks the call
// stack) — used to inline the logo PNG into the SVG as a data URI. Mirrors the
// identical helper in src/pages/api/qr.ts (dashboard logo embed).
function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

// Deterministic per (target, style) — memoize for the isolate's lifetime,
// mirroring /api/qr's decodeOk. ponytail: clear-at-cap bounds memory.
const ONESHOT_DECODE_CAP = 512;
const oneshotDecodeMemo = new Map<string, boolean>();
function oneshotDecodeOk(target: string, memoKey: string, style: QrStyle): boolean {
  const key = `${target}|${memoKey}`;
  const hit = oneshotDecodeMemo.get(key);
  if (hit !== undefined) return hit;
  const ok = decodeMatchesStyle(target, style);
  if (oneshotDecodeMemo.size >= ONESHOT_DECODE_CAP) oneshotDecodeMemo.clear();
  oneshotDecodeMemo.set(key, ok);
  return ok;
}

const FORMATS = new Set(["png", "svg", "pdf"]);
const LABELS = new Set(["minimal", "framed", "arrow"]);
// Same 1–12in bound + default as /api/qr: under 1" a QR won't scan, over 12" wastes a sheet.
const MIN_SIZE_IN = 1;
const MAX_SIZE_IN = 12;
const MAX_URL_LEN = 2048;

// The one-shot QR renders the buyer's OWN url — either plain, a curated registry style
// (style_id), or an arbitrary validated dark/light pair (Task 2/3's "My colors"). The
// PAID download always renders whatever is PERSISTED on the row at fulfillment; a
// preview (unpaid) can request a look via query params for the picker/inline <img>.
//
// Two ways in:
//  - session_id → the bearer credential. Resolves to a PAID, non-refunded row and lets the
//    buyer download PNG/SVG/PDF of THEIR url. No account: the session id IS the auth.
//  - url        → an ungated PNG preview of a raw https url (for the inline <img> on /oneshot
//    and /oneshot/done). PNG only — the print-ready SVG/PDF stay behind the paywall.
export const GET: APIRoute = async ({ url, request, locals }) => {
  const sessionId = url.searchParams.get("session_id");
  const previewUrl = url.searchParams.get("url");
  const format = url.searchParams.get("format") ?? "png";
  const size = snapSizeIn(url.searchParams.get("size"));
  const label = (url.searchParams.get("label") ?? "minimal") as ScanLabel;
  const styleParam = url.searchParams.get("style");
  const darkParam = url.searchParams.get("dark");
  const lightParam = url.searchParams.get("light");
  const logoKeyParam = url.searchParams.get("logo_key");

  if (!FORMATS.has(format)) return new Response("invalid format", { status: 400 });
  if (!env.PUBLIC_SITE_URL) return new Response("server misconfigured", { status: 500 });

  let target: string;
  let download: boolean;
  // Style id source differs by path: the PAID download renders the style the buyer
  // purchased (row.style_id), while the preview takes it from the query so
  // the /oneshot picker can show a style before paying. getStyle validates against the
  // registry (falls back to 'plain'), so a bogus/removed id can never emit an unverified
  // code. plain === no style (undefined) so the free path is byte-identical to before.
  let styleId: string;
  // LOOK PERSISTENCE (Task 3): the paid download's dark/light pair — when present —
  // comes ONLY from the stored row, never from the query string.
  let rowDark: string | null = null;
  let rowLight: string | null = null;
  // "My logo" (Task 4): same posture — the paid download's logo key comes ONLY
  // from the stored row, never the query string.
  let rowLogoKey: string | null = null;

  if (sessionId) {
    const row = await env.DB.prepare(
      "SELECT url, refunded, style_id, dark_hex, light_hex, logo_key FROM one_shot_purchases WHERE stripe_session_id=?"
    ).bind(sessionId).first<{ url: string; refunded: number; style_id: string | null; dark_hex: string | null; light_hex: string | null; logo_key: string | null }>();
    if (!row || !row.url) return new Response("not found", { status: 404 }); // url '' = erased (gdpr.ts)
    if (row.refunded) return new Response("refunded", { status: 403 });
    target = row.url;
    download = true;
    styleId = row.style_id ?? "plain";
    rowDark = row.dark_hex;
    rowLight = row.light_hex;
    rowLogoKey = row.logo_key;
  } else if (previewUrl) {
    // Preview is PNG-only so the print-ready formats can't be lifted for free.
    if (format !== "png") return new Response("session required for this format", { status: 400 });
    const u = previewUrl.trim();
    if (!isSafeLinkUrl(u) || u.length > MAX_URL_LEN) return new Response("invalid url", { status: 400 });
    target = u;
    download = false;
    styleId = styleParam ?? "plain";
  } else {
    return new Response("session_id or url required", { status: 400 });
  }

  // "My logo" (Task 4 UI): precedence logo > custom pair > style_id > plain — a logo
  // look always renders on PLAIN colors/shape. The preview's ?logo_key= is only ever
  // handed back by /api/oneshot/logo moments earlier (trusted-immediate-use, not an
  // open R2 reader) — isOneshotLogoKey bounds it to the oneshot-pending/ namespace
  // regardless. An invalid/expired preview key silently falls through to no-logo
  // (low-stakes UI feedback); a paid row's key failing is the founder-invariant net.
  const logoKeySource = download ? rowLogoKey : (logoKeyParam && isOneshotLogoKey(logoKeyParam) ? logoKeyParam : null);
  let logoImage: RgbaImage | undefined;
  let logoBytes: Uint8Array | undefined;
  if (logoKeySource) {
    const obj = await env.QR_ASSETS.get(logoKeySource);
    if (obj) {
      const bytes = new Uint8Array(await obj.arrayBuffer());
      try {
        logoImage = validatePngLogo(bytes);
        logoBytes = bytes;
      } catch { /* stored object isn't a valid PNG — treat as no logo below */ }
    }
  }
  if (download && logoKeySource && !logoImage) {
    return new Response(
      "This QR's saved look could not be verified — contact support so we can re-issue it.",
      { status: 422 }
    );
  }
  const wantsLogo = logoImage !== undefined;

  // "My colors": an arbitrary #rrggbb dark/light pair. The PREVIEW path (Task 4 UI)
  // carries it via query params. The PAID download path never consults query params
  // for this at all — it only ever renders a pair that was PERSISTED to the row at
  // fulfillment (Task 3), so a query param can never override a paid buyer's stored
  // look.
  const wantsCustom = !wantsLogo && (download
    ? rowDark !== null && rowLight !== null
    : styleParam === "custom" || (styleParam === null && darkParam !== null && lightParam !== null));

  let style: QrStyle;
  let styled: boolean;
  // Cache/decode-memo differentiator: curated styles key on their registry id;
  // an arbitrary pair keys on the actual hex values so two different custom
  // pairs for the same url never collide (in the decode memo OR — via the
  // canonicalCacheKey allowlist below — the edge cache).
  let memoKey: string;
  if (wantsLogo) {
    style = getStyle("plain");
    styled = false; // plain colors underneath — the logo overlay gets its own decode gate below
    memoKey = `logo:${logoKeySource}`;
  } else if (wantsCustom) {
    const d = download ? rowDark : darkParam;
    const l = download ? rowLight : lightParam;
    if (!isValidQrColorPair(d, l)) {
      // download: should be unreachable — the webhook only ever stores a validated pair
      // or NULL (Task 3) — but the founder invariant demands the net: refuse honestly
      // rather than silently swap in a different look than what the buyer paid for.
      if (download) {
        return new Response(
          "This QR's saved look could not be verified — contact support so we can re-issue it.",
          { status: 422 }
        );
      }
      return new Response(
        "Pick a dark/light color pair with at least 4.5:1 contrast and dark ink on a light background.",
        { status: 400 }
      );
    }
    style = customStyle(d as string, l as string);
    styled = true;
    memoKey = `custom:${d}:${l}`;
  } else {
    style = getStyle(styleId);
    styled = !isFreeStyle(styleId);
    memoKey = styleId;
  }

  if ((format === "png" || format === "pdf") && (!Number.isFinite(size) || size < MIN_SIZE_IN || size > MAX_SIZE_IN))
    return new Response("invalid size", { status: 400 });
  if (format === "pdf" && !LABELS.has(label))
    return new Response("invalid label", { status: 400 });
  // Guard paid PRINT downloads against an unscannable-at-size code (long url ⇒ dense matrix).
  // The screen preview skips this — it's nominal size, not a print. Shape matters: dots/
  // rounded styles need a larger module floor than squares (see SHAPED_MIN_MODULE_MM).
  if (download && (format === "png" || format === "pdf") && !moduleSizeOk(qrMatrix(target).size, size, style.moduleShape))
    return new Response("qr too dense for this print size", { status: 422 });

  // Every unpaid preview is capped at 2in; the /oneshot picker only needs 168px tiles.
  const renderSize = !download ? Math.min(size, 2) : size;

  // Only the UNGATED preview (download=false: the inline <img>, high volume, PNG-only,
  // no gating to bypass) rides the edge cache. The paid, session-gated download is
  // deliberately NOT cached — caching a per-buyer 200 by URL would let a refunded
  // session keep downloading for a day, so its refund check must run every request.
  // The key carries the size actually rendered, so a capped preview can never
  // be answered from an entry rendered at the requested (larger) size.
  const key = canonicalCacheKey(
    sizeKeyedUrl(url, format, renderSize),
    ["session_id", "url", "format", "size", "label", "download", "style", "dark", "light", "logo_key"],
    request
  );
  if (!download) {
    const hit = await cacheMatch(key);
    if (hit) return hit;
  }

  // The easiest unauthenticated CPU burn in the app (arbitrary url param =
  // infinite key space): bound per IP once past the edge cache.
  if (await ipLimited(env, request, "oneshot_qr", 300)) {
    return new Response("too many QR requests — try again soon", { status: 429, headers: { "cache-control": "no-store" } });
  }

  // The scannability moat: never emit a styled code that its own shape+palette
  // can't decode. Runs AFTER the edge cache and limiter (train review: it is
  // the most expensive step per request) and memoized like /api/qr's decodeOk.
  // Founder invariant net (Task 3): fulfillment re-verifies at DELIVERY too — should be
  // unreachable given checkout's own gate, but a stored-then-failing render must refuse
  // honestly (422) rather than ship a bad code, instead of the generic preview 500.
  if (wantsLogo) {
    // A pixel decode of the logo-composited raster, not just the deterministic
    // margin math — LogoBudgetError (margin/protected refusal) counts as a failure
    // here too. ponytail: no memo cache for this path (far lower volume than the
    // base style path); add one if it ever gets hot.
    let logoDecodeOk: boolean;
    try {
      logoDecodeOk = decodeMatchesStyleWithLogo(target, undefined, logoImage!, ONESHOT_LOGO_AREA);
    } catch {
      logoDecodeOk = false;
    }
    if (!logoDecodeOk) {
      return download
        ? new Response("This QR could not be verified as safely scannable — contact support so we can re-issue it.", { status: 422 })
        : new Response("qr failed decode validation", { status: 500 });
    }
  } else if (styled && !oneshotDecodeOk(target, memoKey, style)) {
    return download
      ? new Response("This QR could not be verified as safely scannable — contact support so we can re-issue it.", { status: 422 })
      : new Response("qr failed decode validation", { status: 500 });
  }

  const disposition = (ext: string): Record<string, string> =>
    download ? { "content-disposition": `attachment; filename="stallcode-qr.${ext}"` } : {};
  const cc: Record<string, string> = download ? {} : { "cache-control": "public, max-age=86400" };

  // plain === no style object, so the free path stays byte-identical (and its edge-cache
  // entries stay valid) — only a purchased non-plain style threads through the renderers.
  const styleArg = styled ? style : undefined;
  let res: Response;
  if (format === "svg") {
    const svg = wantsLogo
      ? await generateQrSvg(target, styleArg, { pngDataUri: `data:image/png;base64,${bytesToBase64(logoBytes!)}`, areaFraction: ONESHOT_LOGO_AREA })
      : await generateQrSvg(target, styleArg);
    res = new Response(svg, {
      status: 200,
      headers: { "content-type": "image/svg+xml; charset=utf-8", ...disposition("svg"), ...cc },
    });
  } else if (format === "pdf") {
    const logo = wantsLogo ? { image: logoImage!, areaFraction: ONESHOT_LOGO_AREA } : undefined;
    const pdf = await renderQrPdf(target, { sizeInches: renderSize, label, style: styleArg, logo });
    res = new Response(pdf as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/pdf", ...disposition("pdf"), ...cc },
    });
  } else {
    const png = wantsLogo
      ? await renderQrPng(target, renderSize, styleArg, { image: logoImage!, areaFraction: ONESHOT_LOGO_AREA })
      : await renderQrPng(target, renderSize, styleArg);
    res = new Response(png as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "image/png", ...disposition("png"), ...cc },
    });
  }

  if (!download) await cachePut(key, res, locals.cfContext);
  return res;
};

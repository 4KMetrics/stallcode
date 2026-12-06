import type { APIRoute } from "astro";
import { isSafeLinkUrl } from "../../../lib/render";
import { getStyle, customStyle, isValidQrColorPair, type QrStyle } from "../../../lib/styles";
import { qrMatrix } from "../../../lib/qr-matrix";
import { moduleSizeOk, decodeMatchesStyle, decodeMatchesStyleWithLogo } from "../../../lib/print-qa";
import { createOneShotCheckout } from "../../../lib/stripe";
import { ipLimited } from "../../../lib/rate-limit";
import { emit } from "../../../lib/telemetry";
import {
  validatePngLogo,
  LogoBudgetError,
  LogoUploadError,
  isOneshotLogoKey,
  ONESHOT_LOGO_AREA,
} from "../../../lib/qr-logo";
import { env } from "cloudflare:workers";

// A QR encodes at most ~2953 bytes at the lowest error-correction level; at level H
// (what we render) the ceiling is far lower, and long urls print as unscannably dense
// codes anyway. 2048 is a generous, safe cap that still rejects abuse payloads.
const MAX_URL_LEN = 2048;

export const POST: APIRoute = async ({ request, locals }) => {
  let body: { url?: string; style?: string; dark?: string; light?: string; logo_key?: string };
  try {
    body = (await request.json()) as { url?: string; style?: string; dark?: string; light?: string; logo_key?: string };
  } catch {
    return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 });
  }

  // Trust boundary: only http(s) (isSafeLinkUrl rejects javascript:/data:/ftp:) and
  // within the length cap. Reject BEFORE the rate limit or Stripe so a bad url never
  // mints a session.
  const url = (body.url ?? "").trim();
  if (!isSafeLinkUrl(url) || url.length > MAX_URL_LEN) {
    return new Response(JSON.stringify({ error: "Enter a link starting with http:// or https://" }), { status: 400 });
  }

  // Cheap per-IP abuse cap: 10 checkouts/hour. Each mints a free Stripe session; an open
  // endpoint is scriptable. Key on a hash (no raw-IP PII at rest) and fail-open — a D1
  // hiccup must never block a buyer.
  if (await ipLimited(env, request, "oneshot", 10)) {
    return new Response(JSON.stringify({ error: "Too many checkouts — try again in an hour." }), { status: 429 });
  }

  // Founder invariant: never mint a session for a look delivery can't honor, at ANY
  // price — the style×URL combo must clear the same density + decode gates the
  // download route enforces, at the default 4in, unconditionally (getStyle falls
  // back to plain for a bogus id, so a tampered style param just gets plain's gate).
  //
  // "My colors" (Task 4 UI): an arbitrary #rrggbb pair takes the same unconditional
  // gate, via the SAME two calls below (moduleSizeOk/decodeMatchesStyle don't care
  // whether the QrStyle came from the registry or customStyle) — an unscannable
  // custom pair 400s here too, before Stripe. style="custom" explicitly, or no
  // &style at all with both colors present, both mean "use the custom pair".
  const style = typeof body.style === "string" ? body.style : undefined;
  const dark = typeof body.dark === "string" ? body.dark : undefined;
  const light = typeof body.light === "string" ? body.light : undefined;
  const wantsCustom = style === "custom" || (style === undefined && dark !== undefined && light !== undefined);

  // "My logo" (Task 4 UI): precedence logo > custom pair > style_id > plain — a
  // logo look always renders on PLAIN colors/shape (the tile is "plain + a logo
  // chip"), so a request that somehow carries both a logo and a color choice
  // renders the logo, discarding the color choice, never the reverse.
  const logoKeyRaw = typeof body.logo_key === "string" ? body.logo_key : undefined;
  let logoImage: ReturnType<typeof validatePngLogo> | undefined;
  if (logoKeyRaw !== undefined) {
    if (!isOneshotLogoKey(logoKeyRaw)) {
      return new Response(JSON.stringify({ error: "invalid logo" }), { status: 400 });
    }
    const obj = await env.QR_ASSETS.get(logoKeyRaw);
    if (!obj) {
      return new Response(JSON.stringify({ error: "That logo upload has expired — upload it again." }), { status: 400 });
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    try {
      logoImage = validatePngLogo(bytes);
    } catch (e) {
      if (e instanceof LogoUploadError) return new Response(JSON.stringify({ error: e.message }), { status: 400 });
      throw e;
    }
  }

  let st: QrStyle;
  if (logoImage) {
    st = getStyle("plain");
  } else if (wantsCustom) {
    if (!isValidQrColorPair(dark, light)) {
      return new Response(
        JSON.stringify({ error: "Pick a dark/light color pair with at least 4.5:1 contrast and dark ink on a light background." }),
        { status: 400 }
      );
    }
    st = customStyle(dark as string, light as string);
  } else {
    st = getStyle(style ?? "plain");
  }

  if (!moduleSizeOk(qrMatrix(url).size, 4, st.moduleShape)) {
    return new Response(JSON.stringify({ error: "That link is too long for this style — shorten it or pick a squarer style." }), { status: 400 });
  }

  // Founder invariant, logo path: a deterministic EC-margin check (planLogoBox)
  // alone isn't proof it scans — decodeMatchesStyleWithLogo actually pixel-decodes
  // the composited raster (print-qa.ts). Both can throw LogoBudgetError (margin/
  // protected-region refusal) — caught the same way as an ordinary decode failure.
  if (logoImage) {
    try {
      if (!decodeMatchesStyleWithLogo(url, undefined, logoImage, ONESHOT_LOGO_AREA)) {
        return new Response(
          JSON.stringify({ error: "That logo can't produce a reliable code for this link — try a smaller/simpler logo or a shorter link." }),
          { status: 400 }
        );
      }
    } catch (e) {
      if (e instanceof LogoBudgetError) return new Response(JSON.stringify({ error: e.message }), { status: 400 });
      throw e;
    }
  } else if (!decodeMatchesStyle(url, st)) {
    return new Response(JSON.stringify({ error: "That style can't produce a reliable code for this link — pick another." }), { status: 400 });
  }

  let checkout;
  try {
    // Conditional call (not a trailing `wantsCustom ? {...} : undefined` 4th arg) so
    // an ordinary curated-style checkout still calls createOneShotCheckout with its
    // original 3-arg shape.
    checkout = logoImage
      ? await createOneShotCheckout(env, url, "plain", undefined, logoKeyRaw)
      : wantsCustom
      ? await createOneShotCheckout(env, url, style ?? "plain", { dark: dark as string, light: light as string })
      : await createOneShotCheckout(env, url, style ?? "plain");
  } catch (e) {
    // Stripe outage / bad key — return JSON the client can show (a 500 HTML body reads as a
    // "network error") and record it.
    emit(env, locals.cfContext, { event_type: "checkout_error", outcome: "failed", sku: "one_shot", error: String(e) });
    return new Response(JSON.stringify({ error: "Could not start checkout — try again shortly" }), { status: 502 });
  }
  return Response.json({ checkoutUrl: checkout.url });
};

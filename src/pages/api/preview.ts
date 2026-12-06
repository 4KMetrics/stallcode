import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { renderBoothHtml, validateLinkBlocks, isValidThemeAccent, isValidThemeBg } from "../../lib/render";
import { ipLimited } from "../../lib/rate-limit";

export const prerender = false;

// The preview primitive: renders a draft snapshot through the REAL
// renderBoothHtml, so every preview (builder column, confirm modal) is
// pixel-identical to the page that ships. Safety is by the same construction
// as the public page: every link passes the shared validateLinkBlock, every
// interpolation is esc()'d, and the emitted document carries CSP
// script-src 'none'. Invalid links are DROPPED (a half-typed row must not
// blank the whole preview while the vendor is mid-keystroke). Oversized
// fields are TRUNCATED, never 400'd — publish accepts them, and a preview
// that errors where publish succeeds silently blanks the see-before-you-pay
// moment (the empty catch in the builder swallows the failure).
const MAX_BODY = 32 * 1024;
const MAX_LINKS = 50; // mirrors what publish actually accepts, not a preview-only cap

export const POST: APIRoute = async ({ request }) => {
  // JSON only: an HTML form (enctype=text/plain) can top-level POST here and
  // have the browser render attacker-authored content on our origin. Forms
  // cannot send application/json, so this kills the content-spoofing path.
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return new Response("unsupported content type", { status: 415 });
  }

  // Per-IP abuse cap, mirroring /api/publish (hashed key, fail-open). The
  // limit is generous — the builder legitimately fires on a 400ms debounce.
  if (await ipLimited(env, request, "preview", 600)) {
    return new Response("too many previews — try again in an hour", { status: 429 });
  }

  // Reject oversized payloads before buffering when the client declares a
  // length; the post-read check stays as the backstop.
  const declared = parseInt(request.headers.get("content-length") ?? "0", 10);
  if (declared > MAX_BODY) return new Response("too large", { status: 400 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response("too large", { status: 400 });

  let body: { name?: unknown; tagline?: unknown; links?: unknown; themeAccent?: unknown; themeBg?: unknown };
  try { body = JSON.parse(raw); } catch { return new Response("invalid json", { status: 400 }); }

  if (typeof body.name !== "string") return new Response("invalid name", { status: 400 });
  const name = body.name.slice(0, 200);
  const tagline = typeof body.tagline === "string" ? body.tagline.slice(0, 200) : "";
  const rawLinks = Array.isArray(body.links) ? body.links.slice(0, MAX_LINKS) : [];

  const links = validateLinkBlocks(rawLinks, "tolerant").blocks;

  const html = renderBoothHtml(
    {
      slug: "preview",
      name,
      tagline,
      avatarUrl: null,
      links,
      status: "active",
      themeAccent: isValidThemeAccent(body.themeAccent) ? body.themeAccent : null,
      themeBg: isValidThemeBg(body.themeBg) ? body.themeBg : null,
    },
    { syntheticPreview: true },
  );

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    },
  });
};

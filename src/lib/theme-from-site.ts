import { isValidThemeAccent, socialBrand, type BoothLink } from "./render";
import { contrastRatio } from "./print-qa";

// Zero-click auto-theme (founder direction 2026-07-18): when a new booth is
// provisioned and its snapshot carries a website link, the booth is BORN in
// the vendor's own colors — no button, no prompt; the dashboard picker stays
// as the override. Born bounded (docs/cost-bounds.md): runs ONCE per new
// vendor page, fetches only the link the vendor themselves saved (validated
// at save time — this is never an open URL proxy), https-only, capped bytes,
// hard timeout, and every failure path returns null so provisioning can
// never be blocked by a slow or hostile site.

const HTML_CAP = 256 * 1024;
const CSS_CAP = 128 * 1024;
const FETCH_TIMEOUT_MS = 3000;
// One stray hex in a page is noise, not a brand.
const MIN_SCORE = 2;
// Stylesheet walk bounds: builders bury palette sheets deep, but provisioning
// awaits this call, so both the count and the wall clock are capped.
const MAX_SHEETS = 4;
const DEADLINE_MS = 6000;
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net"];
// Builder platform sheets that never carry the vendor's palette — walk them
// LAST. Palette-bearing names walk FIRST (Squarespace's site.css sits behind
// 5+ universal sheets; live probes 2026-07-19).
const PLATFORM_SHEET_HOSTS = ["assets.squarespace.com", "definitions.sqspcdn.com"];
const PALETTE_SHEET_RE = /site\.css|versioned-site-css|main_style|custom\.css|theme/i;
// Builder-chrome colors that pollute harvests (Wix editor blues).
const CHROME_HEXES = new Set(["116dff", "3899ec", "2f5dff"]);

// Marketplace pages serve the MARKETPLACE's brand (Etsy orange, Linktree
// gray), never the vendor's — and Etsy 403s bots outright (probes 2026-07-19).
const MARKETPLACE_HOSTS = ["etsy.com", "linktr.ee", "faire.com"];
function isMarketplace(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return MARKETPLACE_HOSTS.some((m) => h === m || h.endsWith("." + m));
}

// The vendor's "website" = the first plain link that isn't a detected social
// or a marketplace profile.
export function firstWebsiteLink(links: BoothLink[]): string | null {
  for (const l of links) {
    if ((l.type && l.type !== "link") || !l.url) continue;
    if (socialBrand(l.url)) continue;
    try {
      const u = new URL(l.url);
      if (u.protocol === "https:" && !isMarketplace(u.hostname)) return l.url;
    } catch { /* malformed — keep looking */ }
  }
  return null;
}

const MAX_REDIRECTS = 3;

// The only thing this module will ever request: a plain public https origin.
// No http, no credentials, no custom port, no IP literal (the URL parser
// already folds decimal/hex forms into dotted quads), no single-label host.
function isFetchable(u: URL): boolean {
  return (
    u.protocol === "https:" && !u.port && !u.username && !u.password &&
    u.hostname.includes(".") && !u.hostname.endsWith(".") && !u.hostname.startsWith("[") && !/^[\d.]+$/.test(u.hostname)
  );
}

// Redirects are followed by hand so each hop is checked BEFORE it is
// requested: `redirect: "follow"` would have already hit whatever the vendor's
// link bounced to (blind SSRF) by the time the caller could look at the final
// URL. `stayOn` pins every hop to one site (the vendor's own page); sheets
// may live on a CDN, so they only get the isFetchable check.
async function fetchCapped(url: string, cap: number, stayOn?: string): Promise<{ text: string; finalUrl: string } | null> {
  let current = new URL(url);
  let res: Response;
  for (let hop = 0; ; hop++) {
    if (!isFetchable(current) || (stayOn && baseDomain(current.hostname) !== stayOn)) return null;
    res = await fetch(current.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: "text/html,text/css;q=0.9,*/*;q=0.1",
        "user-agent": "StallCodeThemeBot/1.0 (+https://stallco.de)",
      },
    });
    if (res.status < 300 || res.status > 399) break;
    const location = res.headers.get("location");
    if (!location || hop >= MAX_REDIRECTS) return null;
    current = new URL(location, current);
  }
  if (!res.ok || !res.body) return null;
  // Stream-cap: never buffer a multi-MB page into Worker memory.
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < cap) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => {});
  const buf = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.length, buf.length - off);
    buf.set(c.subarray(0, n), off);
    off += n;
    if (off >= buf.length) break;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf), finalUrl: current.href };
}

// Registrable-ish domain (last two labels): janes.example and shop.janes.example
// match; a parked-domain redirect to another business does not.
function baseDomain(hostname: string): string {
  return hostname.toLowerCase().split(".").slice(-2).join(".");
}

function normHex(h: string): string {
  const x = h.toLowerCase();
  return x.length === 3 ? x[0] + x[0] + x[1] + x[1] + x[2] + x[2] : x;
}
function toHex(r: number, g: number, b: number): string {
  return [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}
// hsl(h, s%, l%) → rrggbb. Squarespace publishes its whole palette this way
// (custom props like --accent-hsl: 358.95, 70.37%, 31.76%), so a hex/rgb-only
// harvest is blind to an entire site-builder ecosystem (Grüße Bakery, 2026-07-19).
function hslToHex(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)))));
  };
  return toHex(f(0), f(8), f(4));
}
function satLum(hex: string): { s: number; l: number } {
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
  return { s, l };
}

export async function suggestThemeFromSite(
  siteUrl: string
): Promise<{ accent: string; bg: "light" | "dark" | null } | null> {
  try {
    const requested = new URL(siteUrl);
    if (requested.protocol !== "https:") return null;
    // Dead domains get parked/301'd to unrelated businesses (live probe
    // 2026-07-19) — never harvest a stranger's brand, and never even request
    // it: fetchCapped refuses any hop that leaves the vendor's own site.
    const htmlRes = await fetchCapped(siteUrl, HTML_CAP, baseDomain(requested.hostname));
    if (!htmlRes) return null;
    // Inline SVGs (payment-wallet logos, social glyphs) carry foreign brand
    // hexes — strip before harvesting.
    const html = htmlRes.text.replace(/<svg[\s\S]*?<\/svg>/gi, "");

    const votes = new Map<string, number>();
    const add = (hex: string, w: number) => {
      if (CHROME_HEXES.has(hex)) return; // builder-UI colors, never the brand
      votes.set(hex, (votes.get(hex) ?? 0) + w);
    };
    const collect = (text: string, w: number) => {
      for (const m of text.matchAll(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) add(normHex(m[1]), w);
      for (const m of text.matchAll(/rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/g)) {
        const [r, g, b] = [+m[1], +m[2], +m[3]];
        if (r < 256 && g < 256 && b < 256) add(toHex(r, g, b), w);
      }
      for (const m of text.matchAll(/hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/g)) {
        add(hslToHex(+m[1], +m[2], +m[3]), w);
      }
      // Site-builder palette custom props (--accent-hsl et al). The bare
      // --accent-hsl IS the site's declared accent — weight it like
      // theme-color; siblings (dark/light/safe variants) vote normally.
      for (const m of text.matchAll(/--([\w-]*?)-?hsl\s*:\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/gi)) {
        const declared = m[1].toLowerCase() === "accent";
        add(hslToHex(+m[2], +m[3], +m[4]), declared ? 5 : w);
      }
      // Bare R,G,B triplets in color-named custom props — Wix (--color_18:1,66,53)
      // and Shopify Dawn (--color-background: 51,79,180). The name must mention
      // color/rgb so layout triplets (--grid-cols: 1,2,3) never vote. Weight 2:
      // a declared palette entry is a deliberate choice, not a stray value.
      for (const m of text.matchAll(/--[\w-]*(?:color|rgb)[\w-]*\s*:\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*[;}]/gi)) {
        const [r, g, b] = [+m[1], +m[2], +m[3]];
        if (r < 256 && g < 256 && b < 256) add(toHex(r, g, b), 2 * w);
      }
    };

    // Accent = most frequent SATURATED color; near-white/near-black are ground
    // votes (they pick light vs dark), greys are neither.
    const tally = () => {
      let best: string | null = null;
      let bestScore = 0;
      let lightVotes = 0;
      let darkVotes = 0;
      for (const [hex, count] of votes) {
        const { s, l } = satLum(hex);
        if (l > 0.92) { lightVotes += count; continue; }
        if (l < 0.08) { darkVotes += count; continue; }
        if (s < 0.25) continue;
        const score = count * (0.5 + s);
        if (score > bestScore) { bestScore = score; best = hex; }
      }
      return { best, bestScore, lightVotes, darkVotes };
    };

    collect(html, 1);
    // The site's own declared brand color is the strongest signal there is.
    const meta =
      html.match(/<meta[^>]+name=["']theme-color["'][^>]+content=["']\s*#([0-9a-fA-F]{3,6})/i) ??
      html.match(/<meta[^>]+content=["']\s*#([0-9a-fA-F]{3,6})["']\s*[^>]*name=["']theme-color["']/i);
    if (meta && (meta[1].length === 3 || meta[1].length === 6)) add(normHex(meta[1]), 5);

    // Walk up to MAX_SHEETS non-font stylesheets (builders bury the palette
    // sheets deep — Squarespace's site css was the 5th link). Early-break once
    // confident; DEADLINE_MS bounds the whole walk (provisioning awaits this).
    if (tally().bestScore < MIN_SCORE) {
      const started = Date.now();
      const seen = new Set<string>();
      const hrefs: string[] = [];
      for (const m of html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi)) hrefs.push(m[1]);
      for (const m of html.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']stylesheet["']/gi)) hrefs.push(m[1]);
      // Palette-bearing names first, platform sheets last (Squarespace's
      // site.css hides behind 5+ universal sheets — MAX_SHEETS would never
      // reach it in document order). Stable sort keeps ties in page order.
      const scored = hrefs.map((href, i) => {
        let score = 0;
        if (PALETTE_SHEET_RE.test(href)) score += 2;
        try {
          const host = new URL(href, htmlRes.finalUrl).hostname;
          if (PLATFORM_SHEET_HOSTS.some((h) => host.endsWith(h))) score -= 2;
        } catch { /* scored at parse time below */ }
        return { href, i, score };
      }).sort((a, b) => b.score - a.score || a.i - b.i);
      let fetched = 0;
      for (const { href } of scored) {
        if (fetched >= MAX_SHEETS || Date.now() - started > DEADLINE_MS) break;
        try {
          const cssUrl = new URL(href, htmlRes.finalUrl);
          if (cssUrl.protocol !== "https:") continue;
          if (FONT_HOSTS.some((h) => cssUrl.hostname.endsWith(h))) continue;
          if (seen.has(cssUrl.href)) continue;
          seen.add(cssUrl.href);
          fetched++;
          const sheet = await fetchCapped(cssUrl.href, CSS_CAP);
          if (sheet) collect(sheet.text, 1);
          if (tally().bestScore >= MIN_SCORE) break;
        } catch { /* bad href — skip the sheet */ }
      }
    }

    const { best, bestScore, lightVotes, darkVotes } = tally();
    if (!best || bestScore < MIN_SCORE) return null;
    const accent = "#" + best;
    if (!isValidThemeAccent(accent)) return null;
    const bg =
      lightVotes >= 3 && lightVotes > darkVotes ? "light" as const
      : darkVotes >= 3 && darkVotes > lightVotes ? "dark" as const
      : null;
    return { accent, bg };
  } catch {
    return null; // any failure: the booth simply gets the default theme
  }
}

// "My brand" (plan-feat-look-step.md Task 4): the QR print floor (isValidQrColorPair,
// 4.5:1 + dark-on-light) is far stricter than the decorative accent contrast this
// module was built for (a hover-border tint has no floor at all) — a harvested
// accent routinely reads fine on a webpage but fails outright as QR ink on paper.
// The light side of a one-shot QR is ALWAYS near-white paper, never the site's own
// background, so only the dark side is derived, and it's derived by DARKENING —
// lightening could invert polarity (light ink) or wash out the brand color entirely.
// One of the curated registry's own light tones (styles.ts 'midnight'), reused here
// so a harvested pair sits in the same family as a hand-picked preset.
export const HARVESTED_LIGHT = "#faf6ed";

const HEX_RE = /^#[0-9a-f]{6}$/i;
function hexToRgb3(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function rgbToHex3([r, g, b]: readonly [number, number, number]): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

const DARKEN_FACTOR = 0.85; // per step; 0.85^24 ≈ 0.015 — converges to near-black well inside the cap
const MAX_DARKEN_STEPS = 24;

// Deterministic and pure — no randomness, so the same accent always darkens to the
// same dark, and repeat harvests of the same site render identically. Multiplying
// every channel toward zero monotonically drops luminance, so contrast against a
// fixed near-white light only ever rises; black-on-near-white always clears 4.5:1,
// so this is guaranteed to converge well inside the step cap.
export function darkenForContrast(accentHex: string, lightHex: string, minContrast = 4.5): string {
  if (!HEX_RE.test(accentHex) || !HEX_RE.test(lightHex)) return accentHex;
  let rgb: [number, number, number] = hexToRgb3(accentHex);
  const light = hexToRgb3(lightHex);
  for (let i = 0; i < MAX_DARKEN_STEPS && contrastRatio(rgb, light) < minContrast; i++) {
    rgb = [rgb[0] * DARKEN_FACTOR, rgb[1] * DARKEN_FACTOR, rgb[2] * DARKEN_FACTOR];
  }
  return rgbToHex3(rgb);
}

import { brandIconSvg, venmoWordmarkSvg, GLOBE_ICON } from "./brand-icons";
import { validateContactBlock } from "./contact-validation";
import { normalizeSlug, validateSlug } from "./slug";

// A link block is a plain link ({title,url}), payment handle ({type,handle}), or
// contact card ({type,name,...}). `type` absent/unknown === "link" (full backward
// compat — old {title,url} payloads carry no type). Payment blocks store the
// vendor's handle, NEVER a URL: the public href is built from the handle in
// renderLink, so a malicious scheme can't be smuggled through a stored URL.
export type LinkType = "link" | "venmo" | "cashapp" | "paypal" | "stripe" | "contact";
export interface BoothLink {
  type?: LinkType;
  title?: string;
  url?: string;
  handle?: string;
  name?: string;
  phone?: string;
  email?: string;
  website?: string;
}
export interface BoothBlob {
  slug: string;
  name: string;
  tagline: string;
  avatarUrl: string | null;
  links: BoothLink[];
  status: "active" | "read_only" | "archived" | "archived_abusive";
  // Phase-1 theme (both optional): accent = validated #rrggbb hex, bg = 'light' | 'dark'.
  // Absent/null on both = the default dark theme, so theme-less pages render byte-for-byte
  // as they did before theming existed.
  themeAccent?: string | null;
  themeBg?: string | null;
}

// The accent must be EXACTLY '#' + six hex digits. This regex is the injection
// guard, not a nicety: the value lands in a raw <style> block on a script-src 'none'
// booth page, and this shape admits no ';', '}', space, or 'url(' — so no extra CSS
// declaration or rule can ride in on the accent. bg is a hard 'light'|'dark' allowlist.
const THEME_ACCENT_RE = /^#[0-9a-fA-F]{6}$/;
export function isValidThemeAccent(v: unknown): v is string {
  return typeof v === "string" && THEME_ACCENT_RE.test(v);
}
export function isValidThemeBg(v: unknown): v is "light" | "dark" {
  return v === "light" || v === "dark";
}

// Phase-1 theming is PRESETS-SAFE BY CONSTRUCTION: the accent only paints decorative
// surfaces (button hover border + a header bar) — never text and never a text
// background — so no contrast math is needed yet. The light base ships a FIXED,
// pre-chosen readable palette (hardcoded here, not derived from the accent), which
// keeps text at a safe contrast on white no matter what accent the vendor picks.
//
// Exception (2026-07-12): the filled primary button is the ONE place accent
// meets text — its label color is computed per-accent by accentLabelColor()
// (YIQ), so the invariant holds everywhere else and the fill is always readable.
//
// Belt-and-braces: theme values are validated at the API boundary before they're
// stored, and re-validated HERE before they're emitted, because a booth page renders
// raw HTML and a stored row is untrusted input to a <style> block. Anything off
// (a hand-inserted/legacy bad value) falls back to the default theme.
const LIGHT_PALETTE = "--bg: #F0F4E6; --text: #2A3228; --muted: #5F6354;";

function themeCss(blob: BoothBlob): string {
  const accent = isValidThemeAccent(blob.themeAccent) ? blob.themeAccent : null;
  const light = isValidThemeBg(blob.themeBg) && blob.themeBg === "light"; // only 'light' overrides; 'dark'/null = default
  if (!accent && !light) return "";
  const rules: string[] = [];
  if (accent) {
    // A second :root override (accent) + the decorative rules that consume it. The
    // base stylesheet hardcodes its hover color, so these rules are what actually
    // let the accent show — kept out of the base CSS so theme-less pages stay byte-identical.
    rules.push(`:root { --accent: ${accent}; }`);
    rules.push(`.link:hover, .link:active { border-color: var(--accent); }`);
    rules.push(`.header::after { content: ""; display: block; width: 48px; height: 3px; margin: 16px auto 0; background: var(--accent); border-radius: 2px; }`);
    // The filled primary is the one place accent meets text: label color is
    // computed per-accent (YIQ). The ambient glow follows the accent too, so a
    // warm accent never sits on the hardcoded purple wash.
    rules.push(`.link.primary { color: ${accentLabelColor(accent)}; }`);
    rules.push(`.bg-fx { background: radial-gradient(circle at 50% 40%, color-mix(in srgb, var(--accent) 12%, transparent), transparent 50%); }`);
  }
  if (light) {
    // Swap the three consumed palette vars, then re-tune the glass button surfaces:
    // the base .link uses white-alpha fills tuned for a near-black bg and would
    // vanish on white, so give them dark-alpha equivalents for the light base.
    rules.push(`:root { ${LIGHT_PALETTE} }`);
    rules.push(`.link { background: rgba(0, 0, 0, 0.02); border-color: rgba(0, 0, 0, 0.12); }`);
    rules.push(`.link:hover, .link:active { background: rgba(0, 0, 0, 0.05); }`);
    // Light base: the white hairline dissolves on white (hover/active included,
    // matching the base guard's specificity), the neutral group label needs a
    // dark ink, and the glow halves (emitted after the accent rule so this
    // override wins in cascade order).
    rules.push(`.link.primary, .link.primary:hover, .link.primary:active { border-color: rgba(0, 0, 0, 0.15); }`);
    rules.push(`.group-label { color: #5F6354; }`);
    if (accent) rules.push(`.bg-fx { background: radial-gradient(circle at 50% 40%, color-mix(in srgb, var(--accent) 6%, transparent), transparent 50%); }`);
  }
  return "\n" + rules.join("\n");
}

export function kvPageKey(slug: string): string {
  // Version rendered HTML so renderer contract changes invalidate persisted
  // pages. A cache miss self-heals the current generation from D1.
  // v3 = dvh footer fix (#252); v4 = Stripe recipient label + pay note (#234).
  return `page:v4:${slug}`;
}

export function kvPageKeysForDeletion(slug: string): string[] {
  // Prior generations remain deletion targets only; reads/writes use kvPageKey().
  return [kvPageKey(slug), `page:v3:${slug}`, `page:v2:${slug}`, `page:${slug}`];
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

// Output-boundary guard: anything but http(s) renders as a dead "#". The input
// boundaries (links/publish/comp-provision) reject via isSafeLinkUrl so vendors
// learn at save time; this stays as the backstop for legacy/hand-inserted rows.
export function isSafeLinkUrl(u: unknown): boolean {
  return typeof u === "string" && /^https?:\/\//i.test(u.trim());
}

function safeHref(u: string): string {
  const t = (u ?? "").trim();
  return isSafeLinkUrl(t) ? t : "#";
}

// Per-type handle rules. Cashtags are written "$name" but stored bare. The rules
// live next to renderLink so validation (input boundary) and href construction
// (output boundary) can never drift apart.
const HANDLE_RULES: Record<"venmo" | "cashapp" | "paypal", { re: RegExp; msg: string }> = {
  venmo:   { re: /^[A-Za-z0-9_-]{3,30}$/,        msg: "Venmo username must be 3–30 letters, numbers, dashes or underscores." },
  cashapp: { re: /^[A-Za-z][A-Za-z0-9_]{0,19}$/, msg: "Cashtag must start with a letter, then up to 19 letters, numbers or underscores." },
  paypal:  { re: /^[A-Za-z0-9]{3,20}$/,          msg: "PayPal.Me name must be 3–20 letters or numbers." },
};

const STRIPE_PAYMENT_LINK_PREFIX = "https://buy.stripe.com/";
const STRIPE_PAYMENT_LINK_TOKEN_RE = /^[A-Za-z0-9_-]+$/;

function stripePaymentLinkToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const token = value.startsWith(STRIPE_PAYMENT_LINK_PREFIX)
    ? value.slice(STRIPE_PAYMENT_LINK_PREFIX.length)
    : value;
  return token.length <= 2048 && STRIPE_PAYMENT_LINK_TOKEN_RE.test(token)
    ? token
    : null;
}

const PAY_BRANDS = {
  venmo:   { cls: "pay-venmo",   host: "https://venmo.com/u/", handle: (h: string) => `@${h}`,          name: "Venmo" },
  cashapp: { cls: "pay-cashapp", host: "https://cash.app/$",   handle: (h: string) => `$${h}`,          name: "Cash App" },
  paypal:  { cls: "pay-paypal",  host: "https://paypal.me/",   handle: (h: string) => `PayPal.Me/${h}`, name: "PayPal" },
  stripe:  { cls: "pay-stripe",  host: STRIPE_PAYMENT_LINK_PREFIX, handle: (h: string) => h,             name: "Stripe" },
} as const;

// Social auto-branding: detection is on the registrable host of the already
// server-validated https URL. Suffix match on "." + key so subdomains match
// but lookalikes (evil-instagram.com.attacker.tld) never do. Stripe colors
// are flat hexes only (ink rule: brand may only paint a 4px stripe); brands
// whose mark is black/white use var(--text) so the stripe survives both themes.
const SOCIAL_BRANDS: Record<string, { cls: string; name: string; icon: string }> = {
  "instagram.com": { cls: "soc-instagram", name: "Instagram", icon: "instagram" },
  "facebook.com":  { cls: "soc-facebook",  name: "Facebook",  icon: "facebook" },
  "tiktok.com":    { cls: "soc-tiktok",    name: "TikTok",    icon: "tiktok" },
  "youtube.com":   { cls: "soc-youtube",   name: "YouTube",   icon: "youtube" },
  "youtu.be":      { cls: "soc-youtube",   name: "YouTube",   icon: "youtube" },
  "x.com":         { cls: "soc-x",         name: "X",         icon: "x" },
  "twitter.com":   { cls: "soc-x",         name: "X",         icon: "x" },
};

export function socialBrand(url: string): { cls: string; name: string; icon: string } | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const key of Object.keys(SOCIAL_BRANDS)) {
    if (host === key || host.endsWith("." + key)) return SOCIAL_BRANDS[key];
  }
  return null;
}

// The one place accent meets text (the filled primary button). Label color is
// chosen at render time by YIQ luminance, which formally supplies the
// "contrast math" the phase-1 invariant comment deferred to phase 2.
export function accentLabelColor(hex: string): "#142418" | "#f5f0e0" {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 128 ? "#142418" : "#f5f0e0";
}

// Shared validator for every place a link block enters the system. Returns a
// normalized contact/payment block or the byte-identical legacy {title,url}.
export function validateLinkBlock(raw: unknown): { ok: true; block: BoothLink } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "invalid link data" };
  const r = raw as {
    type?: unknown;
    title?: unknown;
    url?: unknown;
    handle?: unknown;
    name?: unknown;
    phone?: unknown;
    email?: unknown;
    website?: unknown;
  };

  if (r.type === "contact") {
    const contact = validateContactBlock(r);
    return contact.ok
      ? { ok: true, block: contact.block }
      : { ok: false, error: contact.error };
  }

  if (r.type === "venmo" || r.type === "cashapp" || r.type === "paypal") {
    let handle = typeof r.handle === "string" ? r.handle.trim() : "";
    if (r.type === "cashapp") handle = handle.replace(/^\$/, ""); // "$name" → "name"
    const rule = HANDLE_RULES[r.type];
    if (!rule.re.test(handle)) return { ok: false, error: rule.msg };
    return { ok: true, block: { type: r.type, handle } };
  }

  if (r.type === "stripe") {
    const handle = stripePaymentLinkToken(r.handle);
    if (handle === null) {
      return {
        ok: false,
        error: "Stripe needs a valid https://buy.stripe.com payment link.",
      };
    }
    if (handle.startsWith("test_")) {
      return {
        ok: false,
        error: "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
      };
    }
    return { ok: true, block: { type: "stripe", handle } };
  }

  // No/unknown type => a plain link. Same shape check the API has always enforced.
  const { title, url } = r;
  if (typeof title !== "string" || typeof url !== "string" || title.length > 200 || url.length > 2048) {
    return { ok: false, error: "invalid link data" };
  }
  if (!isSafeLinkUrl(url)) {
    return { ok: false, error: `link "${title || url}" must start with http:// or https://` };
  }
  return { ok: true, block: { title, url } };
}

export function validateLinkBlocks(
  raw: unknown[],
  mode: "strict" | "tolerant",
): { blocks: BoothLink[]; error?: string } {
  const blocks: BoothLink[] = [];
  let hasContact = false;
  for (const item of raw) {
    const validated = validateLinkBlock(item);
    if (!validated.ok) {
      if (mode === "strict") return { blocks: [], error: validated.error };
      continue;
    }
    if (validated.block.type === "contact") {
      if (hasContact) {
        if (mode === "strict") return { blocks: [], error: "Only one contact card is allowed." };
        continue;
      }
      hasContact = true;
    }
    blocks.push(validated.block);
  }
  return { blocks };
}

// Payment rows render at delay 0 — instant beats cute for the thing the
// customer scanned to use. esc() every interpolation (CSP script-src 'none').
function renderPayRow(l: BoothLink, boothName: string): string {
  const style = "animation-delay: 0s";
  if (l.type === "venmo" || l.type === "cashapp" || l.type === "paypal" || l.type === "stripe") {
    const validated = validateLinkBlock(l);
    if (!validated.ok) return "";
    const b = PAY_BRANDS[l.type];
    const raw = validated.block.handle ?? "";
    const shown = b.handle(raw);
    // Official-button treatment (founder decision 2026-07-18, variant B of the
    // A/B: wordmark ONLY, exactly like the networks' own checkout buttons).
    // The visible face is the wordmark; the handle stays in the aria-label and
    // the href, and the payment app shows the recipient before money moves.
    const wordmark =
      l.type === "stripe"
        ? `<span class="pr-wordmark"><img class="row-icon" src="/icons/heroicons/credit-card.svg" alt="" aria-hidden="true"><span class="pr-word">Card</span><img class="pay-chevron" src="/icons/heroicons/chevron-right.svg" alt="" aria-hidden="true"></span>`
        : l.type === "venmo"
          ? `<span class="pr-wordmark" role="img" aria-label="Venmo">${venmoWordmarkSvg()}</span>`
          : l.type === "paypal"
            ? `<span class="pr-wordmark" role="img" aria-label="PayPal">${brandIconSvg("paypal") ?? ""}<span class="pr-word pp">PayPal</span></span>`
            : `<span class="pr-wordmark" role="img" aria-label="Cash App">${brandIconSvg("cashapp") ?? ""}<span class="pr-word">Cash App</span></span>`;
    const label = l.type === "stripe"
      ? `Pay ${boothName} by card — opens Stripe`
      : `${b.name} — ${shown}`;
    return `<a class="payrow tap ${b.cls}" style="${style}" href="${b.host}${esc(raw)}" rel="noopener nofollow" target="_blank" aria-label="${esc(label)}">${wordmark}</a>`;
  }
  return "";
}

// A typed block whose type the renderer no longer recognizes (e.g. zelle rows
// saved before 2026-07-18) must vanish gracefully, not 500 the page.
export function isKnownBlock(l: BoothLink): boolean {
  if (!l.type || l.type === "link") return Boolean(l.title && l.url);
  return l.type === "venmo" || l.type === "cashapp" || l.type === "paypal" || l.type === "stripe";
}

export function isPaymentBlock(l: BoothLink): boolean {
  return l.type === "venmo" || l.type === "cashapp" || l.type === "paypal" || l.type === "stripe";
}

// Every page: the first plain link is the page's single filled element
// ("your first link is your main button" — owner rule 2026-07-12; amended
// same day to apply on zero-payment pages too). Primary wins over a social
// stripe: fill is the accent tier, stripe is the brand tier, and one element
// never carries both.
// FIND US chips (founder mockup pick B, 2026-07-18): detected social links
// render as official-color circular chips — the SECOND recorded exemption to
// the stripe-only ink rule (payments were the first). The vendor's title (or
// the network name) rides in the aria-label.
function renderSocialChip(l: BoothLink, i: number): string {
  const soc = socialBrand(l.url ?? "")!;
  const icon = brandIconSvg(soc.icon) ?? "";
  const label = l.title && l.title.trim() ? l.title.trim() : soc.name;
  return `<a class="chip ${soc.cls}" style="animation-delay: ${i * 0.1}s" href="${esc(safeHref(l.url ?? ""))}" rel="noopener nofollow" target="_blank" aria-label="${esc(label)}">${icon}</a>`;
}
function isSocialLink(l: BoothLink): boolean {
  return Boolean((!l.type || l.type === "link") && l.url && socialBrand(l.url));
}

function renderFindLink(l: BoothLink, i: number, primary: boolean): string {
  const style = `animation-delay: ${i * 0.1}s`;
  const soc = !primary && l.url ? socialBrand(l.url) : null;
  const cls = primary ? "link primary" : soc ? `link ${soc.cls}` : "link";
  // Recognition is carried by the mark: brand icon on socials, globe on
  // generic links. Monochrome currentColor so it inherits the label ink.
  const icon = soc ? (brandIconSvg(soc.icon) ?? "") : GLOBE_ICON;
  return `<a class="${cls}" style="${style}" href="${esc(safeHref(l.url ?? ""))}" rel="noopener nofollow" target="_blank">${icon}${esc(l.title ?? "")}</a>`;
}

function firstValidContact(links: BoothLink[]): BoothLink | null {
  for (const link of links) {
    if (link.type !== "contact") continue;
    const validated = validateLinkBlock(link);
    if (validated.ok && validated.block.type === "contact") return validated.block;
  }
  return null;
}

function renderContactRow(slug: string, syntheticPreview: boolean): string {
  const content = `<span class="contact-icon" aria-hidden="true"></span><span>Save contact</span><span class="contact-chevron" aria-hidden="true"></span>`;
  return syntheticPreview
    ? `<div class="contact-row" aria-label="Save contact" aria-disabled="true">${content}</div>`
    : `<a class="contact-row" href="/${esc(slug)}.vcf" aria-label="Save contact">${content}</a>`;
}

export function renderBoothHtml(
  blob: BoothBlob,
  context: { syntheticPreview?: boolean } = {},
): string {
  if (blob.status === "archived" || blob.status === "archived_abusive") {
    return offlineStub();
  }
  const slug = normalizeSlug(blob.slug);
  const contact = validateSlug(blob.slug).ok ? firstValidContact(blob.links) : null;
  const contactHtml = contact ? renderContactRow(slug, context.syntheticPreview === true) : "";
  const contactCss = contact ? `
.contact-row {
  display: grid; grid-template-columns: 24px 1fr 18px; align-items: center; gap: 12px;
  width: 100%; margin-top: 16px; padding: 16px;
  background: transparent;
  border: 1px solid #d8a030;
  border-radius: 14px;
  color: var(--text); text-decoration: none; text-align: left; font-weight: 600;
}
.contact-icon, .contact-chevron { display: block; background-color: currentColor; }
.contact-icon { width: 24px; height: 24px; -webkit-mask: url("/icons/heroicons/identification.svg") center / contain no-repeat; mask: url("/icons/heroicons/identification.svg") center / contain no-repeat; }
.contact-chevron { width: 18px; height: 18px; -webkit-mask: url("/icons/heroicons/chevron-right.svg") center / contain no-repeat; mask: url("/icons/heroicons/chevron-right.svg") center / contain no-repeat; }
.contact-row[aria-disabled="true"] { cursor: default; }
` : "";
  // Unknown-typed rows (pre-removal zelle data) drop here — page renders on.
  const known = blob.links.filter(isKnownBlock);
  const payRows = known.filter(isPaymentBlock).map((l) => renderPayRow(l, blob.name)).filter(Boolean);
  const finds = known.filter((l) => !isPaymentBlock(l));
  // Zero payments → the legacy flat structure, byte-for-byte (stability clause).
  // The two-column grid (and the 700px main it needs) exists only when BOTH
  // groups do — a payments-only page in a 1fr 1fr grid would render the card
  // lopsided in the right half under a centered header.
  const socials = finds.filter(isSocialLink);
  const rows = finds.filter((l) => !isSocialLink(l));
  const chips = socials.length === 0 ? "" : `<div class="chips">
    ${socials.map((l, i) => renderSocialChip(l, i)).join("\n    ")}
  </div>`;
  const twoCol = payRows.length > 0 && (finds.length > 0 || contact !== null);
  const payGroup = payRows.length === 0 ? "" : `<div class="group paygroup"><div class="paycard"><p class="group-label">Pay with</p><p class="pay-note">Payments go directly to the vendor.</p><div class="payrows">
    ${payRows.join("\n    ")}
  </div></div></div>`;
  const rowsHtml = `<div class="links">
    ${rows.map((l, i) => renderFindLink(l, i, i === 0)).join("\n    ")}
  </div>`;
  const body = payRows.length === 0
    ? rowsHtml + chips + contactHtml
    : !twoCol
      ? payGroup
      : `<div class="cols">${payGroup}<div class="group findgroup"><p class="group-label">Find us</p>${rowsHtml}${chips}${contactHtml}</div></div>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="format-detection" content="telephone=no">
<title>${esc(blob.name)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'none'">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
<style>
:root { --bg: #142418; --text: #f5f0e0; --muted: #8a9488; --accent: #d8a030; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: 'Outfit', system-ui, sans-serif;
  background-color: var(--bg);
  color: var(--text);
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 40px 24px;
  position: relative;
  overflow-x: hidden;
}
.bg-fx {
  position: fixed; top: -50%; left: -50%; width: 200%; height: 200%;
  background: radial-gradient(circle at 50% 50%, rgba(216, 160, 48, 0.13), transparent 50%),
              radial-gradient(circle at 80% 20%, rgba(72, 160, 232, 0.08), transparent 40%);
  z-index: -1; pointer-events: none;
}
main { width: 100%; max-width: 480px; min-height: calc(100vh - 80px); min-height: calc(100dvh - 80px); z-index: 1; text-align: center; display: flex; flex-direction: column; }
.header { margin-bottom: 32px; animation: fadeIn 0.6s ease-out forwards; }
h1 { font-size: 28px; font-weight: 700; margin-bottom: 8px; }
.tagline { font-size: 16px; color: var(--muted); }
.links { display: flex; flex-direction: column; gap: 16px; width: 100%; }
.link {
  display: flex; align-items: center; justify-content: center;
  width: 100%; padding: 18px 24px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 16px;
  color: var(--text); text-decoration: none; font-weight: 600; font-size: 16px;
  backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
  transition: all 0.2s ease;
  animation: slideUp 0.5s ease-out backwards;
}
.link:hover, .link:active {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(139, 92, 246, 0.4);
  transform: translateY(-2px);
}
/* Payment actions sit directly on the booth. Stripe alone uses a quiet paper
   row because the customer chooses a method, not a processor brand. */
.paycard { background: transparent; text-align: left; }
.payrows { display: flex; flex-direction: column; gap: 10px; }
.payrow { display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 16px; border-radius: 14px; border: 1px solid rgba(0, 0, 0, 0.10); border-left: 4px solid var(--brand); text-align: left; text-decoration: none; color: #16141a; font-weight: 600; animation: slideUp 0.5s ease-out backwards; }
.payrow.tap { justify-content: center; padding: 16px; }
/* Processor-branded rows keep their familiar colors. Stripe is the exception:
   an ivory Card action with only a restrained purple edge. */
.payrow.tap.pay-venmo { background: #008CFF; border-color: #008CFF; }
.payrow.tap.pay-venmo { color: #ffffff; }
.payrow.tap.pay-paypal { background: #FFC439; border-color: #FFC439; }
.payrow.tap.pay-paypal { color: #142C8E; }
.payrow.tap.pay-paypal .row-icon { color: #142C8E; }
.payrow.tap.pay-stripe { background: #faf9f7; border-color: rgba(20, 36, 24, 0.12); border-left-color: #635BFF; color: #142418; justify-content: flex-start; }
.payrow.tap.pay-cashapp { background: #00D632; border-color: #00D632; }
.payrow.tap.pay-cashapp { color: #000000; }
.payrow.tap:hover, .payrow.tap:active { filter: brightness(1.08); }
.pr-wordmark { display: flex; align-items: center; justify-content: center; gap: 8px; }
.pr-wordmark-svg { height: 20px; width: auto; display: block; }
.pr-wordmark .row-icon { width: 22px; height: 22px; }
.pr-word { font-size: 20px; font-weight: 800; letter-spacing: -0.01em; }
.pr-word.pp { font-style: italic; }
.pay-stripe .pr-wordmark { display: grid; grid-template-columns: 22px 1fr 18px; gap: 12px; width: 100%; }
.pay-stripe .pr-word { font-size: 18px; font-weight: 700; white-space: nowrap; }
.pay-stripe .pay-chevron { width: 18px; height: 18px; }${contactCss}
/* Social chips: official brand colors (second ink-rule exemption, after the
   pay buttons). Inset hairline keeps black chips visible on dark themes. */
.chips { display: flex; justify-content: center; gap: 14px; flex-wrap: wrap; margin-top: 16px; animation: slideUp 0.5s ease-out backwards; }
.chip { width: 52px; height: 52px; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #ffffff; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.16); }
.chip .row-icon { width: 24px; height: 24px; }
.chip.soc-instagram { background: linear-gradient(45deg, #FEDA75 0%, #FA7E1E 25%, #D62976 55%, #962FBF 80%, #4F5BD5 100%); }
.chip.soc-facebook { background: #1877F2; }
.chip.soc-youtube { background: #FF0000; }
.chip.soc-tiktok { background: #010101; }
.chip.soc-x { background: #000000; }
.chip:hover, .chip:active { filter: brightness(1.1); }
/* Tactile press: on the phones these pages are viewed on, a tap COMPRESSES
   the row (the hover lift stays for desktop pointers). Emitted after the
   hover rules so :active wins the cascade. */
.link:active, .payrow.tap:active { transform: scale(0.98); }
.row-icon { flex: 0 0 auto; }
.link .row-icon { margin-right: 10px; opacity: 0.92; }
.pay-venmo   { --brand: #3D95CE; }
.pay-cashapp { --brand: #00D632; }
.pay-paypal  { --brand: #0070BA; }
.pay-stripe  { --brand: #635BFF; }
/* Grouped layout. Labels are quiet via size/tracking, NEVER via low contrast
   (sunlight); they are always neutral — never accent, never brand (ink rule). */
.group-label { text-align: left; font-size: 11px; font-weight: 600; letter-spacing: 0.10em; text-transform: uppercase; color: #d4d4da; margin: 0 0 10px; }
.pay-note { color: var(--muted); font-size: 12px; line-height: 1.4; margin: -4px 0 12px; }
.cols { display: block; }
.group + .group { margin-top: 26px; }
/* The ONE filled element on the page (ink tier 1). Label color for non-default
   accents is emitted per-accent by themeCss via accentLabelColor(). */
.link.primary { background: var(--accent); border: 1px solid rgba(255, 255, 255, 0.25); color: #142418; }
/* (0,3,0) specificity: outranks every later .link:hover repaint from themeCss,
   so the single filled button never dissolves under a tap or hover. */
.link.primary:hover, .link.primary:active { background: var(--accent); border-color: rgba(255, 255, 255, 0.25); }
.soc-instagram { border-left: 4px solid #E4405F; }
.soc-facebook  { border-left: 4px solid #1877F2; }
.soc-tiktok    { border-left: 4px solid var(--text); }
.soc-youtube   { border-left: 4px solid #FF0000; }
.soc-x         { border-left: 4px solid var(--text); }
@media (min-width: 640px) {
  main.grouped { max-width: 700px; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; align-items: start; }
  .findgroup { grid-column: 1; grid-row: 1; }
  .paygroup { grid-column: 2; grid-row: 1; }
  .group + .group { margin-top: 0; }
}
.footer { margin-top: auto; padding-top: 48px; font-size: 13px; color: #555; }
.footer a { color: var(--muted); text-decoration: none; }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes slideUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) { .link, .payrow { animation: none; } }${themeCss(blob)}
</style>
</head>
<body>
<div class="bg-fx"></div>
<main${twoCol ? ' class="grouped"' : ""}>
  <div class="header">
    <h1>${esc(blob.name)}</h1>
    <p class="tagline">${esc(blob.tagline)}</p>
  </div>
  ${body}
  <div class="footer"><a href="https://stallco.de">Powered by StallCode</a> · <a href="mailto:contact@stallco.de?subject=Report%20page%3A%20stallco.de%2F${esc(encodeURIComponent(blob.slug))}">Report this page</a></div>
</main>
</body>
</html>`;
}

function offlineStub(): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;padding:48px;text-align:center;color:#555}</style>
</head><body><p>This booth page is currently offline.</p></body></html>`;
}

import { describe, it, expect } from "vitest";
import { renderBoothHtml, kvPageKey, kvPageKeysForDeletion, isValidThemeAccent, isValidThemeBg, validateLinkBlock, socialBrand, accentLabelColor, type BoothBlob } from "./render";

const blob: BoothBlob = {
  slug: "jordan",
  name: "Jordan's Candle Co.",
  tagline: "Hand-poured · Brooklyn",
  avatarUrl: null,
  links: [
    { title: "Shop on Etsy", url: "https://etsy.com/shop/jordan" },
    { title: "Instagram", url: "https://instagram.com/jordan" },
  ],
  status: "active",
};

describe("kvPageKey", () => {
  it("versions rendered HTML so stale KV blobs from an older renderer cannot survive deployment", () => {
    expect(kvPageKey("jordan")).toBe("page:v4:jordan");
  });

  it("retains every prior generation as a lifecycle and privacy deletion target", () => {
    expect(kvPageKeysForDeletion("jordan")).toEqual([
      "page:v4:jordan",
      "page:v3:jordan",
      "page:v2:jordan",
      "page:jordan",
    ]);
  });
});

describe("renderBoothHtml", () => {
  it("includes name, tagline, and link titles", () => {
    const html = renderBoothHtml(blob);
    expect(html).toContain("Jordan&#x27;s Candle Co."); // HTML-escaped apostrophe
    expect(html).toContain("Hand-poured");
    expect(html).toContain("Shop on Etsy");
    expect(html).toContain('href="https://etsy.com/shop/jordan"');
  });

  it("escapes HTML in user content (XSS guard)", () => {
    const html = renderBoothHtml({ ...blob, name: "<script>alert(1)</script>" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders an offline stub for archived pages with no link content", () => {
    const html = renderBoothHtml({ ...blob, status: "archived", links: [] });
    expect(html.toLowerCase()).toContain("offline");
    expect(html).not.toContain("Shop on Etsy");
  });

  it("neutralizes a javascript: link url (no executable href on the public page)", () => {
    const html = renderBoothHtml({
      slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active",
      links: [{ title: "evil", url: "javascript:alert(document.cookie)" }],
    });
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="#"');
  });

  it("carries a Report-this-page mailto in the footer (abuse-report path, safe-harbor support)", () => {
    const html = renderBoothHtml(blob);
    expect(html).toContain("Report this page");
    expect(html).toContain("mailto:contact@stallco.de?subject=Report%20page%3A%20stallco.de%2Fjordan");
  });

  it("links 'Powered by StallCode' to the single canonical host", () => {
    const html = renderBoothHtml(blob);
    expect(html).toContain('<a href="https://stallco.de">Powered by StallCode</a>');
  });

  it("anchors sparse booths to the dynamic viewport after the vh fallback", () => {
    const html = renderBoothHtml({ ...blob, links: [blob.links[0]] });
    expect(html).toContain("min-height: 100vh;\n  min-height: 100dvh;");
    expect(html).toContain(
      "min-height: calc(100vh - 80px); min-height: calc(100dvh - 80px);",
    );
  });

  // Founder 2026-07-19: booth pages carry ONE credit ("Powered by StallCode");
  // no second brand belongs on the vendor surface.
  it("does not credit 4KM on booth pages", () => {
    const html = renderBoothHtml(blob);
    expect(html).not.toContain("4km.ai\">4KM");
    expect(html).not.toContain("with love");
  });

  it("preserves a normal https link url", () => {
    const html = renderBoothHtml({
      slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active",
      links: [{ title: "ok", url: "https://etsy.com/shop/x" }],
    });
    expect(html).toContain('href="https://etsy.com/shop/x"');
  });

  // The first link is the page's main button on every page (owner rule);
  // non-first plain links keep the pre-grouping anchor shape (asserted in the
  // grouped-layout describe below).
  it("fills the first link as primary even on a single-link page", () => {
    const html = renderBoothHtml({
      slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active",
      links: [{ title: "Shop on Etsy", url: "https://etsy.com/shop/jordan" }],
    });
    expect(html).toMatch(
      /<a class="link primary" style="animation-delay: 0s" href="https:\/\/etsy\.com\/shop\/jordan" rel="noopener nofollow" target="_blank"><svg class="row-icon"[^>]*>[\s\S]*?<\/svg>Shop on Etsy<\/a>/
    );
  });
});

// Payment rows: the href is BUILT server-side from a validated handle (never a
// stored URL), so a malicious scheme is impossible by construction. esc() stays
// as the render-boundary backstop for any hand-inserted row.
describe("renderBoothHtml — payment rows", () => {
  const base = { slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active" as const };

  it("renders a Venmo tap row: official wordmark only, handle in aria/href", () => {
    const html = renderBoothHtml({ ...base, links: [{ type: "venmo", handle: "jordan" }] });
    expect(html).toMatch(/<a class="payrow tap pay-venmo"[^>]*href="https:\/\/venmo\.com\/u\/jordan"/);
    // Official-button face (variant B, founder decision 2026-07-18): the venmo
    // wordmark SVG is the whole face; the recipient rides in aria-label + href
    // and is confirmed inside the payment app before money moves.
    expect(html).toMatch(/<span class="pr-wordmark" role="img" aria-label="Venmo"><svg class="pr-wordmark-svg" viewBox="0 9\.4 24 5\.4"/);
    expect(html).toMatch(/aria-label="Venmo — @jordan"/);
    expect(html).not.toMatch(/pay-venmo".*?pr-handle/);
  });

  it("renders Stripe from the fixed host as a one-line Card action", () => {
    const html = renderBoothHtml({
      ...base,
      links: [{ type: "stripe", handle: "live_abc-123" }],
    });
    expect(html).toContain('class="payrow tap pay-stripe"');
    expect(html).toContain('href="https://buy.stripe.com/live_abc-123"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener nofollow"');
    expect(html).toContain('aria-label="Pay X by card — opens Stripe"');
    expect(html).toContain('<span class="pr-word">Card</span>');
    expect(html).toContain('src="/icons/heroicons/credit-card.svg"');
    expect(html).toContain('src="/icons/heroicons/chevron-right.svg"');
    expect(html).not.toContain("Card + wallets");
    expect(html).not.toContain("Pay with Stripe");
    expect(html).not.toContain("Google Pay when available");
    expect(html).not.toContain(">live_abc-123<");
    expect(html).not.toContain("<script");
    expect(html).toContain("script-src 'none'");
  });

  it("escapes the booth name in the Stripe accessible label", () => {
    const html = renderBoothHtml({
      ...base,
      name: 'A " <Booth>',
      links: [{ type: "stripe", handle: "live_abc" }],
    });
    expect(html).toContain(
      'aria-label="Pay A &quot; &lt;Booth&gt; by card — opens Stripe"',
    );
  });

  it("renders PayPal and Cash App official wordmark faces", () => {
    const html = renderBoothHtml({ ...base, links: [
      { type: "paypal", handle: "jordan" },
      { type: "cashapp", handle: "jordan" },
    ] });
    expect(html).toMatch(/aria-label="PayPal">.*<span class="pr-word pp">PayPal<\/span>/);
    expect(html).toMatch(/aria-label="Cash App">.*<span class="pr-word">Cash App<\/span>/);
    expect(html).toMatch(/aria-label="PayPal — PayPal\.Me\/jordan"/);
    expect(html).toMatch(/aria-label="Cash App — \$jordan"/);
    expect(html).toContain(
      '<p class="group-label">Pay with</p><p class="pay-note">Payments go directly to the vendor.</p>',
    );
  });

  it("uses the approved quiet Stripe row and bright-green Cash App treatment", () => {
    const html = renderBoothHtml({
      ...base,
      links: [
        { type: "stripe", handle: "live_abc" },
        { type: "cashapp", handle: "Jordan" },
      ],
    });
    expect(html).toContain(
      ".payrow.tap.pay-stripe { background: #faf9f7; border-color: rgba(20, 36, 24, 0.12); border-left-color: #635BFF; color: #142418; justify-content: flex-start; }",
    );
    expect(html).toContain(".paycard { background: transparent;");
    expect(html).toContain(
      ".payrow.tap.pay-cashapp { background: #00D632; border-color: #00D632; }",
    );
    expect(html).toContain('href="https://cash.app/$Jordan"');
  });

  it("drops legacy zelle rows defensively — page renders, no crash, no zelle artifacts", () => {
    // Zelle was hard-removed 2026-07-18. Live pages (gruesse) still carry saved
    // zelle rows in D1; a self-heal or re-render must shed them silently.
    const html = renderBoothHtml({ ...base, links: [
      { type: "venmo", handle: "jordan" },
      { type: "zelle", handle: "5551234567" } as never,
      { title: "Order", url: "https://example.org" },
    ] });
    expect(html).toContain("pay-venmo");
    expect(html).not.toContain("zelle");
    expect(html).not.toContain("5551234567");
    expect(html).toContain("Order");
  });

  it("rejects new zelle blocks at validation", () => {
    const v = validateLinkBlock({ type: "zelle", handle: "5551234567" });
    expect(v.ok).toBe(false);
  });

  it("drops historical Apple Cash rows without crashing", () => {
    const html = renderBoothHtml({
      ...base,
      links: [{ type: "applecash", handle: "5551234567" } as never],
    });
    expect(html).not.toContain("Apple Cash");
    expect(html).not.toContain("5551234567");
  });

  it("builds Cash App and PayPal hrefs from typed-form handles (face is wordmark-only)", () => {
    const html = renderBoothHtml({ ...base, links: [{ type: "cashapp", handle: "Jordan" }, { type: "paypal", handle: "jordan" }] });
    expect(html).toContain('href="https://cash.app/$Jordan"');
    expect(html).toContain('aria-label="Cash App — $Jordan"');
    expect(html).toContain('href="https://paypal.me/jordan"');
    expect(html).toContain('aria-label="PayPal — PayPal.Me/jordan"');
  });

  it("drops invalid stored payment handles and preserves valid siblings", () => {
    const html = renderBoothHtml({
      ...base,
      links: [
        { type: "stripe", handle: "live_ok" },
        { type: "stripe", handle: "live/bad" },
        { type: "stripe", handle: "live?bad=1" },
        { type: "stripe", handle: "test_bad" },
        { type: "venmo", handle: "jordan" },
        { type: "venmo", handle: '"><script>alert(1)</script>' },
        { type: "cashapp", handle: "not-valid!" },
        { type: "paypal", handle: "not-valid!" },
      ],
    });
    expect(html).toContain('href="https://buy.stripe.com/live_ok"');
    expect(html).toContain('href="https://venmo.com/u/jordan"');
    expect(html).not.toContain("live/bad");
    expect(html).not.toContain("live?bad=1");
    expect(html).not.toContain("test_bad");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("&lt;script&gt;");
    expect(html).not.toContain("not-valid!");
    const body = html.slice(html.indexOf("<body>"));
    expect(body.match(/<a class="payrow tap /g) ?? []).toHaveLength(2);
    expect(body.match(/<a class="payrow tap pay-stripe"/g) ?? []).toHaveLength(1);
    expect(body.match(/<a class="payrow tap pay-venmo"/g) ?? []).toHaveLength(1);
    expect(body).not.toContain('<a class="payrow tap pay-cashapp"');
    expect(body).not.toContain('<a class="payrow tap pay-paypal"');
  });
});

describe("socialBrand — auto-branding known social hosts", () => {
  it("detects each supported network by registrable host", () => {
    expect(socialBrand("https://instagram.com/gruesse")).toEqual({ cls: "soc-instagram", name: "Instagram", icon: "instagram" });
    expect(socialBrand("https://www.facebook.com/x")).toEqual({ cls: "soc-facebook", name: "Facebook", icon: "facebook" });
    expect(socialBrand("https://www.tiktok.com/@x")).toEqual({ cls: "soc-tiktok", name: "TikTok", icon: "tiktok" });
    expect(socialBrand("https://youtube.com/@x")).toEqual({ cls: "soc-youtube", name: "YouTube", icon: "youtube" });
    expect(socialBrand("https://youtu.be/abc")).toEqual({ cls: "soc-youtube", name: "YouTube", icon: "youtube" });
    expect(socialBrand("https://x.com/x")).toEqual({ cls: "soc-x", name: "X", icon: "x" });
    expect(socialBrand("https://twitter.com/x")).toEqual({ cls: "soc-x", name: "X", icon: "x" });
  });

  it("returns null for unknown hosts, lookalike hosts, and junk", () => {
    expect(socialBrand("https://gruessebakery.com/order")).toBeNull();
    expect(socialBrand("https://evil-instagram.com.attacker.tld/x")).toBeNull();
    expect(socialBrand("https://notinstagram.com/x")).toBeNull();
    expect(socialBrand("not a url")).toBeNull();
  });
});

describe("accentLabelColor — YIQ contrast pick for the filled primary", () => {
  it("dark label on light accents, light label on dark accents", () => {
    expect(accentLabelColor("#ffee00")).toBe("#142418");
    expect(accentLabelColor("#a5f3fc")).toBe("#142418");
    expect(accentLabelColor("#8b5cf6")).toBe("#f5f0e0");
    expect(accentLabelColor("#111111")).toBe("#f5f0e0");
  });
});

describe("validateLinkBlock — Stripe Payment Links", () => {
  it("normalizes a full Stripe Payment Link to its token", () => {
    expect(validateLinkBlock({
      type: "stripe",
      handle: " https://buy.stripe.com/live_abc-123 ",
    })).toEqual({
      ok: true,
      block: { type: "stripe", handle: "live_abc-123" },
    });
  });

  it("accepts an already-normalized token when stored data is revalidated", () => {
    expect(validateLinkBlock({
      type: "stripe",
      handle: "live_abc-123",
    })).toEqual({
      ok: true,
      block: { type: "stripe", handle: "live_abc-123" },
    });
  });

  it.each([
    "https://buy.stripe.com/test_anything",
    "test_anything",
  ])("rejects Stripe test mode %s with specific guidance", (handle) => {
    expect(validateLinkBlock({ type: "stripe", handle })).toEqual({
      ok: false,
      error: "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
    });
  });

  it("does not reject a live token merely beginning with test", () => {
    expect(validateLinkBlock({
      type: "stripe",
      handle: "https://buy.stripe.com/testabc",
    })).toEqual({
      ok: true,
      block: { type: "stripe", handle: "testabc" },
    });
  });

  it.each([
    "http://buy.stripe.com/test_abc",
    "https://stripe.com/test_abc",
    "https://buy.stripe.com.evil.example/test_abc",
    "https://user:pass@buy.stripe.com/test_abc",
    "https://buy.stripe.com:443/test_abc",
    "https://buy.stripe.com/",
    "https://buy.stripe.com/test_abc/extra",
    "https://buy.stripe.com/test_abc?x=1",
    "https://buy.stripe.com/test_abc#x",
    "https://buy.stripe.com/test.abc",
  ])("rejects %s", (handle) => {
    expect(validateLinkBlock({ type: "stripe", handle })).toEqual({
      ok: false,
      error: "Stripe needs a valid https://buy.stripe.com payment link.",
    });
  });
});

describe("validateLinkBlock — contact cards", () => {
  it("normalizes a valid contact and omits blank optional fields", () => {
    expect(validateLinkBlock({
      type: "contact",
      name: "  Jordan Rivera  ",
      phone: "  +1 (425) 555-0123  ",
      email: "  jordan@example.com  ",
      website: "  https://example.com/contact  ",
    })).toEqual({
      ok: true,
      block: {
        type: "contact",
        name: "Jordan Rivera",
        phone: "+1 (425) 555-0123",
        email: "jordan@example.com",
        website: "https://example.com/contact",
      },
    });

    expect(validateLinkBlock({
      type: "contact",
      name: "Jordan",
      phone: "4255550123",
      email: "  ",
      website: "",
    })).toEqual({
      ok: true,
      block: { type: "contact", name: "Jordan", phone: "4255550123" },
    });
  });

  it.each([
    { type: "contact", name: " ", phone: "4255550123" },
    { type: "contact", name: "x".repeat(101), phone: "4255550123" },
    { type: "contact", name: "Jordan" },
    { type: "contact", name: "Jordan", phone: "123456" },
    { type: "contact", name: "Jordan", phone: "12 34 56" },
    { type: "contact", name: "Jordan", phone: "4255550!" },
    { type: "contact", name: "Jordan", phone: "1".repeat(31) },
    { type: "contact", name: "Jordan", email: "@example.com" },
    { type: "contact", name: "Jordan", email: "jordan@" },
    { type: "contact", name: "Jordan", email: "jordan@@example.com" },
    { type: "contact", name: "Jordan", email: "jordan @example.com" },
    { type: "contact", name: "Jordan", email: `${"a".repeat(250)}@x.com` },
    { type: "contact", name: "Jordan", website: "example.com" },
    { type: "contact", name: "Jordan", website: "ftp://example.com" },
    { type: "contact", name: "Jordan", website: "https://" },
    { type: "contact", name: "Jordan", website: `https://example.com/${"x".repeat(2030)}` },
  ])("rejects an invalid contact payload: $name", (payload) => {
    expect(validateLinkBlock(payload).ok).toBe(false);
  });
});

describe("renderBoothHtml — grouped layout", () => {
  const base = { slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active" as const };
  const mixed = { ...base, links: [
    { title: "Order cookies", url: "https://gruessebakery.com/order" },
    { type: "venmo" as const, handle: "gruesse" },
    { title: "Instagram", url: "https://instagram.com/gruesse" },
    { type: "stripe" as const, handle: "live_abc" },
  ]};

  it("partitions into Pay with (first in DOM) and Find us, preserving intra-group order", () => {
    const html = renderBoothHtml(mixed);
    // Assert on the BODY only — .pay-venmo etc. also appear in the stylesheet,
    // so whole-document indexOf would pass regardless of actual DOM order.
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain('class="group-label">Pay with<');
    expect(body).toContain(
      '<p class="group-label">Pay with</p><p class="pay-note">Payments go directly to the vendor.</p>',
    );
    expect(body).toContain('class="group-label">Find us<');
    expect(body.indexOf("pay-venmo")).toBeGreaterThan(-1);
    expect(body.indexOf("pay-venmo")).toBeLessThan(body.indexOf("Order cookies"));
    expect(body.indexOf("pay-venmo")).toBeLessThan(body.indexOf("pay-stripe"));
    expect(body).toContain('<div class="paycard">');
    expect(body).toContain('class="cols"');
    expect(body).toContain('<main class="grouped">');
  });

  it("gives the FIRST find-us link the primary fill; socials leave the rows for chips", () => {
    const html = renderBoothHtml(mixed);
    expect(html).toMatch(/<a class="link primary"[^>]*>[\s\S]*?Order cookies<\/a>/);
    // Mockup pick B (2026-07-18): socials render as official-color chips with
    // the vendor's title as the accessible name, not as striped rows.
    expect(html).toMatch(/<a class="chip soc-instagram"[^>]*aria-label="Instagram"/);
    expect(html).not.toMatch(/<a class="link soc-instagram"/);
  });

  it("renders the Pay with group when only payment methods exist — single column, no grid", () => {
    const html = renderBoothHtml({ ...base, links: [{ type: "stripe", handle: "live_abc" }] });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain('class="group-label">Pay with<');
    expect(body).toContain(
      '<p class="group-label">Pay with</p><p class="pay-note">Payments go directly to the vendor.</p>',
    );
    expect(body).not.toContain('class="group-label">Find us<');
    expect(body).not.toContain("link primary"); // payments-only → no fill
    // With no Find us group there is no two-column grid to be lopsided in:
    // the card renders in the normal 480px single column.
    expect(body).not.toContain('class="cols"');
    expect(body).not.toContain('<main class="grouped">');
  });

  it("does not render an empty payment group for invalid-only stored data", () => {
    const html = renderBoothHtml({
      ...base,
      links: [{ type: "stripe", handle: "test_invalid" }],
    });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).not.toContain('class="group-label">Pay with<');
    expect(body).not.toContain('<div class="paycard">');
    expect(body).not.toContain('class="cols"');
    expect(body).not.toContain('<main class="grouped">');
  });

  it("invalid payments do not change the layout of valid find/contact siblings", () => {
    const html = renderBoothHtml({
      ...base,
      links: [
        { type: "stripe", handle: "live/bad" },
        { title: "Order", url: "https://example.com/order" },
        { type: "contact", name: "Jordan", email: "jordan@example.com" },
      ],
    });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain(">Order</a>");
    expect(body).toContain('class="contact-row"');
    expect(body).not.toContain('class="group-label">Pay with<');
    expect(body).not.toContain('class="group-label">Find us<');
    expect(body).not.toContain('class="cols"');
    expect(body).not.toContain('<main class="grouped">');
  });

  it("keeps the primary's fill and hairline under hover/active on both themes", () => {
    const grouped = { ...base, links: [{ title: "Order", url: "https://a.com" }, { type: "venmo" as const, handle: "alex" }] };
    const dark = renderBoothHtml({ ...grouped, themeAccent: "#ff5722" });
    // Base rule outranks themeCss's .link:hover (0,2,0) — fill and hairline survive a tap.
    expect(dark).toContain(".link.primary:hover, .link.primary:active { background: var(--accent); border-color: rgba(255, 255, 255, 0.25); }");
    const light = renderBoothHtml({ ...grouped, themeBg: "light" });
    expect(light).toContain(".link.primary, .link.primary:hover, .link.primary:active { border-color: rgba(0, 0, 0, 0.15); }");
    // Light theme also re-colors the group label — #d4d4da is invisible on white.
    expect(light).toContain(".group-label { color: #5F6354; }");
  });

  // Owner amendment (2026-07-12 evening): polish applies to ALL pages — the
  // original render-unchanged clause hid the primary fill + social stripes
  // from the only real page. Structure (no card/labels/grid) still holds.
  it("zero-payment pages keep the ungrouped structure but get the polish", () => {
    const html = renderBoothHtml({ ...base, links: [
      { title: "Shop on Etsy", url: "https://etsy.com/shop/jordan" },
      { title: "Instagram", url: "https://instagram.com/jordan" },
      { title: "Menu PDF", url: "https://example.com/menu.pdf" },
    ]});
    const body = html.slice(html.indexOf("<body>"));
    expect(body).not.toContain('<div class="paycard">');
    expect(body).not.toContain('class="group-label">');
    expect(body).not.toContain('<main class="grouped">');
    expect(body).toMatch(/<a class="link primary"[^>]*>[\s\S]*?Shop on Etsy<\/a>/);
    expect(body).toMatch(/<a class="chip soc-instagram"[^>]*aria-label="Instagram"/);
    // Non-first generic links keep the plain anchor shape (globe mark + title).
    // Socials left the row list for the chips, so Menu PDF is row index 1.
    expect(body).toMatch(/<a class="link" style="animation-delay: 0.1s" href="https:\/\/example\.com\/menu\.pdf" rel="noopener nofollow" target="_blank"><svg class="row-icon"[\s\S]*?Menu PDF<\/a>/);
  });

  it("emits the two-column grid CSS gated at 640px", () => {
    const html = renderBoothHtml(mixed);
    expect(html).toMatch(/@media \(min-width: 640px\)[\s\S]*\.findgroup \{ grid-column: 1/);
    expect(html).toMatch(/\.paygroup \{ grid-column: 2/);
  });
});

describe("renderBoothHtml — contact row", () => {
  const base = {
    slug: "jordan",
    name: "Jordan's Candle Co.",
    tagline: "Hand-poured",
    avatarUrl: null,
    status: "active" as const,
  };
  const contact = {
    type: "contact" as const,
    name: "Jordan Rivera",
    email: "jordan@example.com",
  };

  it("renders approved Option 2 with exact copy, official assets, and fixed ochre outline", () => {
    const html = renderBoothHtml({ ...base, links: [contact] });
    const body = html.slice(html.indexOf("<body>"));

    expect(body).toMatch(
      /<a class="contact-row" href="\/jordan\.vcf" aria-label="Save contact">[\s\S]*?Save contact[\s\S]*?<\/a>/,
    );
    expect(html).toContain('url("/icons/heroicons/identification.svg")');
    expect(html).toContain('url("/icons/heroicons/chevron-right.svg")');
    expect(html).toMatch(
      /\.contact-row \{[\s\S]*?background: transparent;[\s\S]*?border: 1px solid #d8a030;[\s\S]*?color: var\(--text\);/,
    );
    expect(body.match(/Save contact/g)).toHaveLength(2);
    expect(body.match(/class="contact-row"/g)).toHaveLength(1);
    expect(body).not.toMatch(/class="contact-row"[^>]*target="_blank"/);
    expect(html).not.toContain("<script");
    expect(html).toContain("script-src 'none'");
  });

  it("places contact last after normal links and social chips, before the unchanged footer", () => {
    const withoutContact = renderBoothHtml({
      ...base,
      links: [
        { title: "Order", url: "https://example.com/order" },
        { title: "Instagram", url: "https://instagram.com/jordan" },
      ],
    });
    const html = renderBoothHtml({
      ...base,
      links: [
        contact,
        { title: "Order", url: "https://example.com/order" },
        { title: "Instagram", url: "https://instagram.com/jordan" },
      ],
    });
    const body = html.slice(html.indexOf("<body>"));
    const footer = (value: string) => value.match(/<div class="footer">.*?<\/div>/)?.[0];
    const header = (value: string) => value.match(/<div class="header">[\s\S]*?<\/div>/)?.[0];

    expect(body.indexOf("Order")).toBeLessThan(body.indexOf('class="chips"'));
    expect(body.indexOf('class="chips"')).toBeLessThan(body.indexOf('class="contact-row"'));
    expect(body.indexOf('class="contact-row"')).toBeLessThan(body.indexOf('class="footer"'));
    expect(footer(html)).toBe(footer(withoutContact));
    expect(header(html)).toBe(header(withoutContact));
  });

  it("groups payment plus contact into two columns with contact in Find us", () => {
    const html = renderBoothHtml({
      ...base,
      links: [{ type: "stripe", handle: "live_abc" }, contact],
    });
    const body = html.slice(html.indexOf("<body>"));

    expect(body).toContain('<main class="grouped">');
    expect(body).toContain('class="cols"');
    expect(body).toMatch(
      /<div class="group findgroup"><p class="group-label">Find us<\/p>[\s\S]*?<a class="contact-row"/,
    );
  });

  it("keeps contact-only and link-plus-contact pages one-column without making contact primary", () => {
    const contactOnly = renderBoothHtml({ ...base, links: [contact] });
    const withLink = renderBoothHtml({
      ...base,
      links: [{ title: "Order", url: "https://example.com/order" }, contact],
    });

    for (const html of [contactOnly, withLink]) {
      const body = html.slice(html.indexOf("<body>"));
      expect(body).not.toContain('class="cols"');
      expect(body).not.toContain('<main class="grouped">');
      expect(body).not.toContain('class="contact-row primary"');
    }
    expect(withLink).toMatch(/<a class="link primary"[^>]*>[\s\S]*?Order<\/a>/);
  });

  it("revalidates contacts, omits invalid data, and renders at most one valid row", () => {
    const html = renderBoothHtml({
      ...base,
      links: [
        { type: "contact", name: "Incomplete" },
        contact,
        { ...contact, name: "Second valid card" },
      ],
    });
    const body = html.slice(html.indexOf("<body>"));

    expect(body.match(/class="contact-row"/g)).toHaveLength(1);
    expect(body).toContain('href="/jordan.vcf"');
    expect(body).not.toContain("Incomplete");
    expect(body).not.toContain("Second valid card");
  });

  it("fails closed for an invalid stored slug", () => {
    const html = renderBoothHtml({ ...base, slug: 'jordan"><script>', links: [contact] });
    expect(html).not.toContain('class="contact-row"');
    expect(html).not.toContain(".vcf");
  });

  it("renders synthetic preview as the same disabled non-anchor row with no functional href", () => {
    const html = renderBoothHtml(
      { ...base, slug: "preview", links: [contact] },
      { syntheticPreview: true },
    );
    const body = html.slice(html.indexOf("<body>"));

    expect(body).toMatch(
      /<div class="contact-row" aria-label="Save contact" aria-disabled="true">[\s\S]*?Save contact[\s\S]*?<\/div>/,
    );
    expect(body).not.toContain("preview.vcf");
    expect(body).not.toMatch(/<a class="contact-row"/);
  });

  it("renders a real public booth named preview with its functional vCard anchor", () => {
    const html = renderBoothHtml({ ...base, slug: "preview", links: [contact] });
    const body = html.slice(html.indexOf("<body>"));

    expect(body).toContain('<a class="contact-row" href="/preview.vcf" aria-label="Save contact">');
    expect(body).not.toContain('aria-disabled="true"');
  });
});

// Theme values feed a raw <style> block on a CSP script-src 'none' page, so the
// accent regex is the injection guard: exactly '#' + six hex digits, nothing else
// can reach the stylesheet. bg is a strict 'light'|'dark' allowlist.
describe("theme validators", () => {
  it("accepts a canonical #rrggbb accent (either case)", () => {
    expect(isValidThemeAccent("#8b5cf6")).toBe(true);
    expect(isValidThemeAccent("#ABCDEF")).toBe(true);
  });

  it("rejects non-hex, short hex, bad hex, injection, and 8-digit hex", () => {
    expect(isValidThemeAccent("red")).toBe(false);            // named color
    expect(isValidThemeAccent("#fff")).toBe(false);           // 3-digit shorthand
    expect(isValidThemeAccent("#gggggg")).toBe(false);        // non-hex digits
    expect(isValidThemeAccent("#fff;background:url(evil)")).toBe(false); // CSS injection
    expect(isValidThemeAccent("#ffffffff")).toBe(false);      // 8-digit (alpha) hex
    expect(isValidThemeAccent("8b5cf6")).toBe(false);         // missing '#'
    expect(isValidThemeAccent(null)).toBe(false);
    expect(isValidThemeAccent(123)).toBe(false);
  });

  it("allowlists bg to exactly 'light' or 'dark' (case-sensitive)", () => {
    expect(isValidThemeBg("light")).toBe(true);
    expect(isValidThemeBg("dark")).toBe(true);
    expect(isValidThemeBg("LIGHT")).toBe(false);
    expect(isValidThemeBg("blue")).toBe(false);
    expect(isValidThemeBg("")).toBe(false);
    expect(isValidThemeBg(null)).toBe(false);
  });
});

// Brand marks: recognition is carried by the icon, not the stripe. Monochrome
// currentColor inline SVGs stay CSP-safe.
describe("renderBoothHtml — social chips", () => {
  const base = { slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active" as const };

  it("renders every detected social as an official-color chip, wrap-safe", () => {
    const html = renderBoothHtml({ ...base, links: [
      { title: "Site", url: "https://janes.example" },
      { title: "IG", url: "https://instagram.com/janes" },
      { title: "Facebook", url: "https://facebook.com/janes" },
      { title: "Watch", url: "https://youtu.be/abc" },
      { title: "TT", url: "https://www.tiktok.com/@janes" },
    ]});
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain('<div class="chips">');
    for (const cls of ["soc-instagram", "soc-facebook", "soc-youtube", "soc-tiktok"]) {
      expect(body).toMatch(new RegExp(`<a class="chip ${cls}"`));
    }
    expect(body).toMatch(/<a class="chip soc-facebook"[^>]*aria-label="Facebook"/);
    // The website keeps the filled primary row.
    expect(body).toMatch(/<a class="link primary"[^>]*>[\s\S]*?Site<\/a>/);
  });

  it("primary selection skips socials — first NON-social link gets the fill", () => {
    const html = renderBoothHtml({ ...base, links: [
      { title: "IG first", url: "https://instagram.com/janes" },
      { title: "The website", url: "https://janes.example" },
    ]});
    expect(html).toMatch(/<a class="link primary"[^>]*>[\s\S]*?The website<\/a>/);
    expect(html).toMatch(/<a class="chip soc-instagram"[^>]*aria-label="IG first"/);
  });
});

describe("renderBoothHtml — brand icons", () => {
  const base = { slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active" as const };

  it("emits the Instagram mark inside its chip and a globe on a generic row", () => {
    const html = renderBoothHtml({ ...base, links: [
      { title: "Menu", url: "https://example.com/menu" },
      { title: "Instagram", url: "https://instagram.com/gruesse" },
    ]});
    const body = html.slice(html.indexOf("<body>"));
    // social: brand mark inside the official-color chip
    expect(body).toMatch(/<a class="chip soc-instagram"[^>]*><svg class="row-icon"[^>]*fill="currentColor"/);
    // generic (here the primary): globe glyph
    expect(body).toMatch(/<a class="link primary"[^>]*><svg class="row-icon"[^>]*stroke="currentColor"/);
  });

  it("emits the Cash App mark and the approved Card icons", () => {
    const html = renderBoothHtml({ ...base, links: [
      { type: "cashapp", handle: "gruesse" },
      { type: "stripe", handle: "live_abc" },
    ]});
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toMatch(/pay-cashapp".*?<span class="pr-wordmark"[^>]*><svg class="row-icon"/);
    expect(body).toContain('<span class="pr-word">Card</span>');
    expect(body).toMatch(/pay-stripe".*?credit-card\.svg.*?chevron-right\.svg/);
    expect(body).not.toContain("Card + wallets");
  });
});

describe("renderBoothHtml — motion policy", () => {
  it("pay rows land instantly (delay 0) and reduced-motion disables animation", () => {
    const html = renderBoothHtml({
      slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active",
      links: [{ type: "venmo", handle: "alex" }, { type: "stripe", handle: "live_abc" }],
    });
    expect(html).toMatch(/<a class="payrow tap pay-venmo" style="animation-delay: 0s"/);
    expect(html).toMatch(/<a class="payrow tap pay-stripe" style="animation-delay: 0s"/);
    expect(html).toContain("@media (prefers-reduced-motion: reduce) { .link, .payrow { animation: none; } }");
  });

  it("press compression: rows scale down under a tap instead of lifting", () => {
    const html = renderBoothHtml({
      slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active",
      links: [{ title: "a", url: "https://a.com" }],
    });
    // Emitted AFTER the hover lift so :active wins the cascade — tactile
    // compression on the phones booth pages are actually viewed on.
    expect(html).toContain(".link:active, .payrow.tap:active { transform: scale(0.98); }");
  });
});

describe("renderBoothHtml — themed primary + accent glow", () => {
  const grouped = {
    slug: "x", name: "X", tagline: "", avatarUrl: null, status: "active" as const,
    links: [{ title: "Order", url: "https://a.com" }, { type: "venmo" as const, handle: "alex" }],
  };

  it("recolors the primary label for a light accent and re-tints the glow", () => {
    const html = renderBoothHtml({ ...grouped, themeAccent: "#ffee00" });
    expect(html).toContain(".link.primary { color: #142418; }");
    expect(html).toContain("color-mix(in srgb, var(--accent) 12%, transparent)");
  });

  it("keeps the light label for dark accents and emits nothing extra without an accent", () => {
    const dark = renderBoothHtml({ ...grouped, themeAccent: "#112233" });
    expect(dark).toContain(".link.primary { color: #f5f0e0; }");
    const plain = renderBoothHtml(grouped);
    expect(plain).not.toContain("color-mix");
  });

  it("swaps the primary hairline on the light theme and drops the glow to 6% with an accent", () => {
    const html = renderBoothHtml({ ...grouped, themeBg: "light", themeAccent: "#ff5722" });
    expect(html).toContain(".link.primary, .link.primary:hover, .link.primary:active { border-color: rgba(0, 0, 0, 0.15); }");
    expect(html).toContain("var(--accent) 6%, transparent");
  });

  it("theme-less grouped pages stay byte-identical (regression re-run)", () => {
    const bare = renderBoothHtml(grouped);
    expect(bare).toBe(renderBoothHtml({ ...grouped, themeAccent: null, themeBg: null }));
  });
});

describe("renderBoothHtml — theming", () => {
  const themed = (t: Partial<BoothBlob>): string =>
    renderBoothHtml({ ...blob, ...t });

  it("emits an accent custom-property override + decorative rules only when a valid accent is set", () => {
    const html = themed({ themeAccent: "#ff5722" });
    expect(html).toContain("--accent: #ff5722");
    // Accent paints decorative surfaces only — button hover border + a header bar.
    expect(html).toContain(".link:hover, .link:active { border-color: var(--accent); }");
    expect(html).toContain(".header::after");
  });

  it("swaps in the fixed light palette (readable text colors, hardcoded) when bg=light", () => {
    const html = themed({ themeBg: "light" });
    expect(html).toContain("--bg: #F0F4E6");
    expect(html).toContain("--text: #2A3228"); // fixed readable text on white, not derived
    expect(html).toContain("--muted: #5F6354");
  });

  it("NEVER emits an invalid stored accent — render-boundary backstop against a bad row", () => {
    const html = themed({ themeAccent: "#fff;background:url(evil)" });
    expect(html).not.toContain("url(evil)");
    expect(html).not.toContain("#fff;background");
    // No accent override emitted at all — only the default :root remains.
    expect(html).not.toContain("--accent: #fff");
    expect((html.match(/:root/g) ?? []).length).toBe(1);
  });

  it("ignores a bad bg value, falling back to the default dark base", () => {
    const html = themed({ themeBg: "midnight" as unknown as "dark" });
    expect(html).not.toContain("--bg: #F0F4E6");
    expect((html.match(/:root/g) ?? []).length).toBe(1);
  });

  // Regression: a page with no theme must render byte-for-byte as before theming
  // existed, so no published page's HTML silently changed on deploy.
  it("renders a theme-less page byte-identically (no theme bytes leak in)", () => {
    const bare = renderBoothHtml(blob);
    const explicitNull = renderBoothHtml({ ...blob, themeAccent: null, themeBg: null });
    expect(bare).toBe(explicitNull);
    // The original :root line is untouched, and there is exactly one :root block.
    expect(bare).toContain(":root { --bg: #142418; --text: #f5f0e0; --muted: #8a9488; --accent: #d8a030; }");
    expect((bare.match(/:root/g) ?? []).length).toBe(1);
    expect(bare).not.toContain("--bg: #F0F4E6");
    expect(bare).not.toContain(".header::after");
  });
});

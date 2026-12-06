import { describe, it, expect, vi, afterEach } from "vitest";
import { suggestThemeFromSite, firstWebsiteLink, darkenForContrast, HARVESTED_LIGHT } from "./theme-from-site";
import { isValidQrColorPair } from "./styles";

const page = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });

afterEach(() => vi.unstubAllGlobals());

describe("firstWebsiteLink", () => {
  it("picks the first plain non-social https link; skips payments, socials, http", () => {
    expect(firstWebsiteLink([
      { type: "venmo", handle: "j" },
      { title: "IG", url: "https://instagram.com/j" },
      { title: "Site", url: "http://insecure.example" },
      { title: "Shop", url: "https://janeshoney.example/shop" },
    ])).toBe("https://janeshoney.example/shop");
  });
  it("null when only socials/payments exist", () => {
    expect(firstWebsiteLink([{ type: "cashapp", handle: "j" }, { title: "IG", url: "https://instagram.com/j" }])).toBe(null);
  });

  // Marketplace pages carry the MARKETPLACE's colors (Etsy orange, Linktree
  // gray), not the vendor's — and Etsy 403s bots anyway (live probes 2026-07-19).
  it("skips marketplace links (etsy/linktree/faire) like socials", () => {
    expect(firstWebsiteLink([
      { title: "Etsy", url: "https://www.etsy.com/shop/janes" },
      { title: "Links", url: "https://linktr.ee/janes" },
      { title: "Faire", url: "https://www.faire.com/brand/janes" },
      { title: "Site", url: "https://janes.example" },
    ])).toBe("https://janes.example");
    expect(firstWebsiteLink([{ title: "Etsy", url: "https://etsy.com/shop/janes" }])).toBe(null);
  });
});

describe("suggestThemeFromSite", () => {
  it("theme-color meta dominates a noisier page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<meta name="theme-color" content="#b05c2e"><style>a{color:#777777}b{color:#888888}</style>`
    )));
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#b05c2e");
  });

  it("frequent saturated color beats frequent grey; near-white counts as light ground", async () => {
    const body = `<style>
      .h{color:#e8940f}.i{background:#e8940f}.j{border-color:#e8940f}
      .g{color:#808080}.g2{color:#808080}.g3{color:#808080}.g4{color:#808080}
      body{background:#ffffff}.card{background:#ffffff}.p{background:#ffffff}
    </style>`;
    vi.stubGlobal("fetch", vi.fn(async () => page(body)));
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#e8940f");
    expect(t?.bg).toBe("light");
  });

  it("an all-grey site yields null (no confident brand)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(`<style>a{color:#777}b{color:#999999}body{background:#fff}</style>`)));
    expect(await suggestThemeFromSite("https://x.example")).toBe(null);
  });

  it("harvests rgb() colors and the first linked stylesheet", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.endsWith("main.css")) return page(`.brand{color:rgb(27, 122, 69)}.b2{color:rgb(27,122,69)}.b3{color:rgb(27,122,69)}`);
      return page(`<link rel="stylesheet" href="/main.css"><p>hi</p>`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#1b7a45");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("non-https url → null without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await suggestThemeFromSite("http://x.example")).toBe(null);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a throwing fetch → null (provisioning never blocks)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("boom"); }));
    expect(await suggestThemeFromSite("https://x.example")).toBe(null);
  });

  it("a single stray hex is below the confidence floor", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(`<p style="color:#b05c2e">once</p>`)));
    expect(await suggestThemeFromSite("https://x.example")).toBe(null);
  });

  // Squarespace (Grüße Bakery, 2026-07-19): the whole palette is HSL custom
  // properties — invisible to a hex/rgb-only harvest.
  it("Squarespace-style --accent-hsl custom property wins as the declared accent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<style>:root{--white-hsl: 0, 0%, 100%; --accent-hsl: 358.95, 70.37%, 31.76%; --lightAccent-hsl: 350, 80%, 94.12%;}</style>`
    )));
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#8a181a");
  });

  it("hsl() literals are harvested like hex/rgb", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<style>.a{color:hsl(122, 60%, 35%)}.b{background:hsla(122, 60%, 35%, .9)}.c{border-color:hsl(122,60%,35%)}</style>`
    )));
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#248f27");
  });

  // Wix (--color_18:1,66,53) and Shopify Dawn (--color-background: 51,79,180)
  // publish palettes as bare R,G,B triplets — live probes 2026-07-19.
  it("parses bare R,G,B triplets in color-named custom props (Wix/Dawn)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<style>:root{--color_18:1,66,53;--color-background: 51,79,180;--grid-cols: 1,2,3;}</style>`
    )));
    const t = await suggestThemeFromSite("https://x.example");
    // #014235 (sat .97) outscores #334fb4 (.56); --grid-cols must NOT vote
    expect(t?.accent).toBe("#014235");
  });

  it("ignores hexes inside inline <svg> (payment-wallet logos)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<svg><path fill="#003087"/><path fill="#003087"/><path fill="#003087"/></svg><p>hi</p>`
    )));
    expect(await suggestThemeFromSite("https://x.example")).toBe(null);
  });

  it("ignores known builder-chrome hexes (Wix UI blue)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<style>.w{color:#116dff}.w2{color:#116dff}.w3{color:#116dff}.b{color:#014235}.b2{color:#014235}.b3{color:#014235}</style>`
    )));
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#014235");
  });

  it("prioritizes palette-bearing sheets over universal platform sheets (Squarespace order)", async () => {
    const links = [
      `<link rel="stylesheet" href="https://assets.squarespace.com/universal/a.css">`,
      `<link rel="stylesheet" href="https://assets.squarespace.com/universal/b.css">`,
      `<link rel="stylesheet" href="https://definitions.sqspcdn.com/c.css">`,
      `<link rel="stylesheet" href="https://assets.squarespace.com/universal/d.css">`,
      `<link rel="stylesheet" href="https://assets.squarespace.com/universal/e.css">`,
      `<link rel="stylesheet" href="https://static1.squarespace.com/static/versioned-site-css/x/site.css">`,
    ].join("");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.endsWith("site.css")) return page(`:root{--accent-hsl: 358.95, 70.37%, 31.76%;}`);
      if (u.includes("squarespace.com/universal") || u.includes("sqspcdn")) return page(`.x{margin:0}`);
      return page(`${links}<p>hi</p>`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const t = await suggestThemeFromSite("https://cookies.example");
    expect(t?.accent).toBe("#8a181a"); // reached site.css despite being the 6th link
  });

  // Redirects are followed by hand so every hop is checked BEFORE it is
  // requested — a vendor-saved link must not turn the Worker into a proxy.
  const BRAND = `<style>.a{color:#b05c2e}.b{color:#b05c2e}.c{color:#b05c2e}</style>`;
  const redirectTo = (location: string) => new Response(null, { status: 301, headers: { location } });
  const fetchedUrls = (m: { mock: { calls: unknown[][] } }) =>
    m.mock.calls.map((c) => String(c[0] instanceof Request ? c[0].url : c[0]));

  it("a cross-domain redirect of the homepage yields null and the target is never requested (parked-domain trap)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("janes.example") ? redirectTo("https://totally-different.example/landing") : page(BRAND));
    vi.stubGlobal("fetch", fetchMock);
    expect(await suggestThemeFromSite("https://janes.example")).toBe(null);
    expect(fetchedUrls(fetchMock)).toEqual(["https://janes.example/"]);
  });

  it("follows a same-site redirect (apex to www) and harvests the page", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
      String(input).startsWith("https://www.") ? page(BRAND) : redirectTo("https://www.janes.example/"));
    vi.stubGlobal("fetch", fetchMock);
    expect((await suggestThemeFromSite("https://janes.example"))?.accent).toBe("#b05c2e");
    expect(fetchMock.mock.calls.every((c) => c[1]?.redirect === "manual")).toBe(true);
  });

  it.each([
    ["plain http", "http://janes.example/"],
    ["an IP address", "https://169.254.169.254/latest/meta-data"],
    ["a custom port", "https://janes.example:8443/"],
    ["a single-label host", "https://localhost/"],
  ])("never requests a redirect target that is %s", async (_label, target) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "https://janes.example/" ? redirectTo(target) : page(BRAND));
    vi.stubGlobal("fetch", fetchMock);
    expect(await suggestThemeFromSite("https://janes.example")).toBe(null);
    expect(fetchedUrls(fetchMock)).toEqual(["https://janes.example/"]);
  });

  it("gives up on a redirect loop instead of following it forever", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => redirectTo(`https://janes.example/hop${++n}`));
    vi.stubGlobal("fetch", fetchMock);
    expect(await suggestThemeFromSite("https://janes.example")).toBe(null);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("does not request a stylesheet on an IP address, a custom port or a dot-terminated single-label host", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      return u === "https://janes.example/"
        ? page(`<link rel="stylesheet" href="https://10.0.0.5/a.css"><link rel="stylesheet" href="https://janes.example:8443/b.css"><link rel="stylesheet" href="https://localhost./c.css"><p>hi</p>`)
        : page(BRAND);
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await suggestThemeFromSite("https://janes.example")).toBe(null);
    expect(fetchedUrls(fetchMock)).toEqual(["https://janes.example/"]);
  });

  it("walks past a fonts-CDN stylesheet to a later color-bearing sheet", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.includes("fonts.googleapis.com")) return page(`@font-face{font-family:X}`);
      if (u.endsWith("site.css")) return page(`:root{--accent-hsl: 358.95, 70.37%, 31.76%;}`);
      return page(`<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=X"><link rel="stylesheet" href="/site.css"><p>hi</p>`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const t = await suggestThemeFromSite("https://x.example");
    expect(t?.accent).toBe("#8a181a");
    // fonts CDN never fetched: html + site.css only
    const urls = fetchMock.mock.calls.map((c) => String(c[0] instanceof Request ? c[0].url : c[0]));
    expect(urls.some((u) => u.includes("fonts.googleapis"))).toBe(false);
  });
});

// "My brand" (Task 4 UI): the deterministic darken step that turns a harvested
// accent into a QR-print-safe dark.
describe("darkenForContrast", () => {
  it("leaves an already-safe dark color untouched", () => {
    expect(darkenForContrast("#1a2b4a", HARVESTED_LIGHT)).toBe("#1a2b4a");
  });

  it("darkens a mid-tone accent until it clears 4.5:1 against the light", () => {
    const dark = darkenForContrast("#b05c2e", HARVESTED_LIGHT);
    expect(isValidQrColorPair(dark, HARVESTED_LIGHT)).toBe(true);
  });

  it("darkens a near-white accent all the way to a valid dark (polarity + contrast both fixed)", () => {
    const dark = darkenForContrast("#fef6e0", HARVESTED_LIGHT);
    expect(isValidQrColorPair(dark, HARVESTED_LIGHT)).toBe(true);
  });

  it("is deterministic — same accent always darkens to the same hex", () => {
    expect(darkenForContrast("#48a0e8", HARVESTED_LIGHT)).toBe(darkenForContrast("#48a0e8", HARVESTED_LIGHT));
  });

  it("black-on-near-white and every saturated color in between all converge to a valid pair", () => {
    for (const accent of ["#000000", "#ff0000", "#00ff00", "#0000ff", "#d8a030", "#f0c040", "#8a181a"]) {
      const dark = darkenForContrast(accent, HARVESTED_LIGHT);
      expect(isValidQrColorPair(dark, HARVESTED_LIGHT)).toBe(true);
    }
  });
});

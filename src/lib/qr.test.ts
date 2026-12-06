import { describe, it, expect } from "vitest";
import { targetUrl, generateQrSvg } from "./qr";
import { getStyle } from "./styles";

describe("targetUrl", () => {
  it("composes the canonical slug URL", () => {
    expect(targetUrl("https://stallco.de", "jordan")).toBe("https://stallco.de/jordan");
  });
  it("strips a trailing slash from the base", () => {
    expect(targetUrl("https://stallco.de/", "jordan")).toBe("https://stallco.de/jordan");
  });
});

describe("generateQrSvg", () => {
  it("returns an SVG string encoding the target URL", async () => {
    const svg = await generateQrSvg("https://stallco.de/jordan");
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
  });
});

describe("generateQrSvg with a style", () => {
  it("embeds the style's dark color as hex", async () => {
    const svg = await generateQrSvg("https://stallco.de/jordan", getStyle("midnight")); // [26,43,74]=#1a2b4a
    expect(svg.toLowerCase()).toContain("#1a2b4a");
  });
  it("plain (no style) stays valid svg", async () => {
    expect(await generateQrSvg("https://stallco.de/jordan")).toContain("<svg");
  });
  it("embeds a linearGradient for a gradient style", async () => {
    const svg = await generateQrSvg("https://stallco.de/jordan", getStyle("sunset"));
    expect(svg).toContain("linearGradient");
    expect(svg).toContain("url(#qrgrad)");
  });
});


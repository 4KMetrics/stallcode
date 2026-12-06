import { describe, it, expect } from "vitest";
import { decodeMatches, moduleSizeMm, moduleSizeOk, contrastRatio, contrastOk, decodeMatchesStyle } from "./print-qa";
import { qrMatrix, MIN_MODULE_MM } from "./qr-matrix";
import { getStyle, type QrStyle } from "./styles";

describe("decodeMatches", () => {
  it("returns true when the rendered QR decodes to the same URL", () => {
    expect(decodeMatches("https://stallco.de/jordans-candle-co")).toBe(true);
  });
});

describe("moduleSizeMm / moduleSizeOk", () => {
  it("computes physical module size and passes the floor at 2 inches", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    expect(moduleSizeMm(m.size, 2)).toBeGreaterThan(MIN_MODULE_MM);
    expect(moduleSizeOk(m.size, 2)).toBe(true);
  });
  it("fails the floor when modules would be sub-0.6mm (177-module grid at 2in)", () => {
    expect(moduleSizeOk(177, 2)).toBe(false);
  });
});

describe("contrast", () => {
  it("black on white is the maximum 21:1 and passes", () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 0);
    expect(contrastOk(getStyle("plain"))).toBe(true);
  });
  it("a near-equal grey pair fails the 4.5:1 floor", () => {
    expect(contrastOk({ id: "x", name: "x", free: false, moduleShape: "square", ecLevel: "H", dark: [150,150,150], light: [180,180,180] } as QrStyle)).toBe(false);
  });
});
describe("decodeMatchesStyle", () => {
  it("a high-contrast style decodes back to the URL", () => {
    expect(decodeMatchesStyle("https://stallco.de/jordan", getStyle("midnight"))).toBe(true);
  });
  it("a low-contrast style fails to decode", () => {
    const bad = { id: "x", name: "x", free: false, moduleShape: "square", ecLevel: "H", dark: [150,150,150], light: [180,180,180] } as QrStyle;
    expect(decodeMatchesStyle("https://stallco.de/jordan", bad)).toBe(false);
  });
});

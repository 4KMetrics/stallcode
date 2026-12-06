import { describe, it, expect } from "vitest";
import { STYLES, getStyle, isFreeStyle, isFinderModule, customStyle, isValidQrColorPair, type QrStyle } from "./styles";
import { contrastOk, contrastRatio, decodeMatchesStyle } from "./print-qa";

describe("STYLES manifest", () => {
  it("has unique ids and at least 10 entries", () => {
    const ids = STYLES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(STYLES.length).toBeGreaterThanOrEqual(10);
  });
  it("includes a free 'plain' style", () => {
    expect(isFreeStyle("plain")).toBe(true);
    const plain = getStyle("plain");
    expect(plain.dark).toEqual([0, 0, 0]);
    expect(plain.light).toEqual([255, 255, 255]);
  });
  it("getStyle falls back to plain for an unknown id", () => {
    expect(getStyle("does-not-exist").id).toBe("plain");
  });
  it("most styles are paid (need the pack)", () => {
    expect(STYLES.filter((s) => !s.free).length).toBeGreaterThanOrEqual(9);
  });
});

describe("every curated style is scannable", () => {
  for (const style of STYLES) {
    it(`${style.id} passes contrast + decodes`, () => {
      expect(contrastOk(style)).toBe(true);
      expect(decodeMatchesStyle("https://stallco.de/jordans-candle-co", style)).toBe(true);
    });
  }
});

// The moat's registry-entry gates: enforced across the whole registry, not at
// runtime. A style that violates any of these cannot enter STYLES.
describe("registry entry gates", () => {
  it("every style declares a valid moduleShape and ecLevel", () => {
    for (const s of STYLES) {
      expect(["square", "rounded", "dots"]).toContain(s.moduleShape);
      expect(["L", "M", "Q", "H"]).toContain(s.ecLevel);
    }
  });

  it("every palette clears the WCAG 4.0 contrast floor (dark & any gradient end vs light)", () => {
    for (const s of STYLES) {
      expect(contrastRatio(s.dark, s.light)).toBeGreaterThanOrEqual(4.0);
      if (s.gradientBottom) expect(contrastRatio(s.gradientBottom, s.light)).toBeGreaterThanOrEqual(4.0);
    }
  });

  it("non-square styles use error correction Q or H", () => {
    for (const s of STYLES) {
      if (s.moduleShape !== "square") expect(["Q", "H"]).toContain(s.ecLevel);
    }
  });

  it("spans both axes: multiple shapes and multiple palettes", () => {
    const shapes = new Set(STYLES.map((s) => s.moduleShape));
    expect(shapes.has("square")).toBe(true);
    expect(shapes.has("rounded")).toBe(true);
    expect(shapes.has("dots")).toBe(true);
    // distinct dark palettes (not one recolored template)
    const palettes = new Set(STYLES.map((s) => s.dark.join(",")));
    expect(palettes.size).toBeGreaterThanOrEqual(8);
  });
});

// "My colors" (Task 4 UI): a buyer-picked arbitrary #rrggbb pair. Same physical
// floor as the curated registry — contrast >= print-qa's 4.5, dark-on-light
// polarity (the printed sheet is always white paper, dark ink).
describe("isValidQrColorPair", () => {
  it("accepts a high-contrast dark-on-light pair", () => {
    expect(isValidQrColorPair("#000000", "#ffffff")).toBe(true);
    expect(isValidQrColorPair("#1a2b4a", "#faf6ed")).toBe(true); // the 'midnight' registry pair
  });

  it("rejects a pair below the 4.5:1 contrast floor", () => {
    expect(isValidQrColorPair("#888888", "#999999")).toBe(false);
  });

  it("rejects inverted polarity (light ink on a dark background) even at high contrast", () => {
    expect(isValidQrColorPair("#ffffff", "#000000")).toBe(false);
  });

  it.each([
    ["missing #", "1a2b4a", "#faf6ed"],
    ["3-digit shorthand", "#fff", "#faf6ed"],
    ["8-digit (alpha) hex", "#ffffffff", "#faf6ed"],
    ["non-hex characters", "#gggggg", "#faf6ed"],
    ["empty string", "", "#faf6ed"],
    ["not a string", 123, "#faf6ed"],
  ])("rejects bad hex: %s", (_label, dark, light) => {
    expect(isValidQrColorPair(dark as unknown, light)).toBe(false);
  });
});

describe("customStyle", () => {
  it("builds a square/ECC-H QrStyle from a validated hex pair", () => {
    const s = customStyle("#1a2b4a", "#faf6ed");
    expect(s.id).toBe("custom");
    expect(s.moduleShape).toBe("square");
    expect(s.ecLevel).toBe("H");
    expect(s.dark).toEqual([26, 43, 74]);
    expect(s.light).toEqual([250, 246, 237]);
  });

  it("the built style passes the same registry gates as a curated style (contrast + decode)", () => {
    const s = customStyle("#1a2b4a", "#faf6ed");
    expect(contrastOk(s)).toBe(true);
    expect(decodeMatchesStyle("https://stallco.de/jordans-candle-co", s)).toBe(true);
  });
});

describe("isFinderModule", () => {
  it("flags the three finder corners and nothing in the payload interior", () => {
    const size = 25;
    expect(isFinderModule(0, 0, size)).toBe(true);      // top-left
    expect(isFinderModule(6, 6, size)).toBe(true);      // top-left edge
    expect(isFinderModule(0, size - 1, size)).toBe(true); // top-right
    expect(isFinderModule(size - 1, 0, size)).toBe(true); // bottom-left
    expect(isFinderModule(size - 1, size - 1, size)).toBe(false); // bottom-right: no finder
    expect(isFinderModule(12, 12, size)).toBe(false);   // interior
  });
});

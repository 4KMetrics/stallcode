import { describe, it, expect } from "vitest";
import jsQR from "jsqr";
import { qrMatrix } from "./qr-matrix";
import { rasterize } from "./qr-raster";
import { contrastRatio } from "./print-qa";
import { HERO_DARK, HERO_LIGHT } from "./styles";
import { HERO_TARGET, HERO_PX_PER_MODULE, heroStyle } from "./qr-hero";

it("encodes the single canonical example URL", () => {
  expect(HERO_TARGET).toBe("https://stallco.de/example");
});

// The decode gate for the landing hero: the exact rasterize path the PNG route
// serves must read back the exact target URL. A homepage QR that doesn't scan
// on a QR product would be self-defeating — these tests block that.
describe("hero QR decode gate", () => {
  for (const theme of ["dark", "light"] as const) {
    it(`${theme} theme round-trips through jsQR`, () => {
      const m = qrMatrix(HERO_TARGET);
      const { data, side } = rasterize(m, HERO_PX_PER_MODULE, heroStyle(theme));
      const decoded = jsQR(data, side, side);
      expect(decoded?.data).toBe(HERO_TARGET);
    });

    it(`${theme} theme decodes after grayscale conversion (sunlight case)`, () => {
      const m = qrMatrix(HERO_TARGET);
      const { data, side } = rasterize(m, HERO_PX_PER_MODULE, heroStyle(theme));
      for (let i = 0; i < data.length; i += 4) {
        const g = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        data[i] = data[i + 1] = data[i + 2] = g;
      }
      const decoded = jsQR(data, side, side);
      expect(decoded?.data).toBe(HERO_TARGET);
    });
  }

  it("both palettes clear the 4.5:1 module/background contrast floor", () => {
    for (const s of [HERO_DARK, HERO_LIGHT]) {
      expect(contrastRatio(s.dark, s.light)).toBeGreaterThanOrEqual(4.5);
      if (s.gradientBottom) expect(contrastRatio(s.gradientBottom, s.light)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("rounded shape does not regress the classic square path", () => {
    const m = qrMatrix(HERO_TARGET);
    const { data, side } = rasterize(m, 8);
    expect(jsQR(data, side, side)?.data).toBe(HERO_TARGET);
  });
});

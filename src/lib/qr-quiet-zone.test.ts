import { describe, it, expect } from "vitest";
import { qrMatrix, QUIET_MODULES } from "./qr-matrix";
import { rasterize } from "./qr-raster";
import { qrModuleRects } from "./qr-pdf";
import { generateQrSvg } from "./qr";
import { getStyle } from "./styles";

// Quiet zone is the white margin a scanner needs to isolate the code from
// surrounding print. The QR spec mandates ≥4 modules; every renderer must emit it.
const url = "https://stallco.de/jordan";

describe("quiet zone ≥ 4 modules", () => {
  it("QUIET_MODULES constant is at least 4", () => {
    expect(QUIET_MODULES).toBeGreaterThanOrEqual(4);
  });

  it("PNG raster leaves a ≥4-module white border on all sides", () => {
    const m = qrMatrix(url);
    const px = 5;
    const { data, side } = rasterize(m, px, getStyle("plain"));
    const bandPx = QUIET_MODULES * px;
    const white = (x: number, y: number) => {
      const i = (y * side + x) * 4;
      return data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255;
    };
    // The last row/col of the quiet band (just before data) must be white on every edge.
    for (let k = 0; k < side; k++) {
      expect(white(k, bandPx - 1)).toBe(true);            // top band
      expect(white(k, side - bandPx)).toBe(true);         // bottom band
      expect(white(bandPx - 1, k)).toBe(true);            // left band
      expect(white(side - bandPx, k)).toBe(true);         // right band
    }
  });

  it("PDF geometry insets every module by ≥4 modules from the page edge", () => {
    const m = qrMatrix(url);
    const modulePt = 8, qrTopY = (m.size + QUIET_MODULES * 2) * modulePt;
    const rects = qrModuleRects(m, modulePt, qrTopY);
    const minX = Math.min(...rects.map((r) => r.x));
    const minY = Math.min(...rects.map((r) => r.y));
    expect(minX).toBeGreaterThanOrEqual(QUIET_MODULES * modulePt - 1e-9);
    expect(minY).toBeGreaterThanOrEqual(QUIET_MODULES * modulePt - 1e-9);
  });

  it("SVG viewBox pads the matrix by ≥4 modules on each side", async () => {
    const m = qrMatrix(url);
    const svg = await generateQrSvg(url, getStyle("plain"));
    const vb = svg.match(/viewBox="0 0 (\d+) \1"/);
    expect(vb).not.toBeNull();
    const total = Number(vb![1]);
    expect(total - m.size).toBeGreaterThanOrEqual(QUIET_MODULES * 2);
  });
});

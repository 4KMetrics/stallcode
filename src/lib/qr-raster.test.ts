import { describe, it, expect } from "vitest";
import { rasterize } from "./qr-raster";
import { qrMatrix, QUIET_MODULES } from "./qr-matrix";
import { getStyle } from "./styles";

describe("rasterize", () => {
  it("produces an RGBA buffer sized (modules + 2*quiet) * pxPerModule square", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    const px = 6;
    const out = rasterize(m, px);
    const side = (m.size + QUIET_MODULES * 2) * px;
    expect(out.side).toBe(side);
    expect(out.data.length).toBe(side * side * 4);
  });
  it("leaves a symmetric QUIET_MODULES-wide white border and paints data module (0,0) black", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    expect(m.isDark(0, 0)).toBe(true); // finder outer corner is dark
    const px = 6;
    const { data, side } = rasterize(m, px);

    // Quiet zone: the entire QUIET_MODULES-wide border is white. Check the last
    // quiet-zone pixel just before the data starts (top-left), on both axes.
    const lastQuietPx = QUIET_MODULES * px - 1;
    const q = (lastQuietPx * side + lastQuietPx) * 4;
    expect([data[q], data[q + 1], data[q + 2], data[q + 3]]).toEqual([255, 255, 255, 255]);

    // First data module (0,0) is dark → its top-left pixel sits at QUIET_MODULES*px.
    const inset = QUIET_MODULES * px;
    const i = (inset * side + inset) * 4;
    expect([data[i], data[i + 1], data[i + 2], data[i + 3]]).toEqual([0, 0, 0, 255]);

    // Symmetry: the bottom-right quiet border is also white (guards the asymmetric-offset bug).
    const brPx = side - 1;
    const br = (brPx * side + brPx) * 4;
    expect([data[br], data[br + 1], data[br + 2], data[br + 3]]).toEqual([255, 255, 255, 255]);
  });
});

describe("rasterize with a style", () => {
  it("paints dark modules in the style color and bg in the light color", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    const px = 6;
    const { data, side } = rasterize(m, px, getStyle("midnight"));
    expect([data[0], data[1], data[2]]).toEqual([250, 246, 237]);
    const inset = 4 * px;
    const i = (inset * side + inset) * 4;
    expect([data[i], data[i + 1], data[i + 2]]).toEqual([26, 43, 74]);
  });
});

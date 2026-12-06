import { describe, it, expect } from "vitest";
import { renderQrPdf, qrModuleRects, type ScanLabel } from "./qr-pdf";
import { qrMatrix, QUIET_MODULES } from "./qr-matrix";
import { getStyle } from "./styles";
import { ONESHOT_LOGO_AREA, type RgbaImage } from "./qr-logo";

describe("renderQrPdf", () => {
  it("returns a PDF (magic header)", async () => {
    const bytes = await renderQrPdf("https://stallco.de/jordan", { sizeInches: 4, label: "minimal" });
    expect(bytes[0]).toBe(0x25); expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x44); expect(bytes[3]).toBe(0x46);
  });
  it("accepts all three label variants without error", async () => {
    for (const label of ["minimal", "framed", "arrow"] as ScanLabel[]) {
      const bytes = await renderQrPdf("https://stallco.de/jordan", { sizeInches: 2, label });
      expect(bytes.length).toBeGreaterThan(500);
    }
  });
});

describe("qrModuleRects (PDF geometry)", () => {
  it("emits one rect per dark module, all modulePt-square", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    let dark = 0;
    for (let r = 0; r < m.size; r++) for (let c = 0; c < m.size; c++) if (m.isDark(r, c)) dark++;
    const rects = qrModuleRects(m, 8, 1000);
    expect(rects.length).toBe(dark);
    expect(rects.every((rr) => rr.size === 8)).toBe(true);
  });

  it("maps row 0 to the TOP (higher y) and the last row to the bottom — upright, not flipped", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    const modulePt = 8, qrTopY = 1000;
    // module (0,0) is dark (finder corner). Its rect top edge should sit just below the
    // top quiet zone: y + size === qrTopY - QUIET_MODULES*modulePt.
    const rects = qrModuleRects(m, modulePt, qrTopY);
    const topLeft = rects.find((rr) => rr.x === QUIET_MODULES * modulePt && Math.abs((rr.y + rr.size) - (qrTopY - QUIET_MODULES * modulePt)) < 1e-9);
    expect(topLeft).toBeDefined();
    // A rect from a later row must have a strictly smaller y than a row-0 rect (rows go down = y decreases).
    const maxY = Math.max(...rects.map((rr) => rr.y));
    const minY = Math.min(...rects.map((rr) => rr.y));
    expect(maxY).toBeGreaterThan(minY); // sanity: vertical extent exists
    // the top-left module's y is at (or near) the maximum y (top of the QR)
    expect(topLeft!.y).toBeCloseTo(maxY, 6);
  });
});

describe("renderQrPdf with a style", () => {
  it("renders a styled PDF without error", async () => {
    const bytes = await renderQrPdf("https://stallco.de/jordan", { sizeInches: 4, label: "minimal", style: getStyle("ocean") });
    expect(bytes[0]).toBe(0x25); // %PDF
  });
});

describe("renderQrPdf with a verified logo", () => {
  it("embeds the logo badge while keeping the QR and print geometry vector", async () => {
    const logo: RgbaImage = {
      width: 2,
      height: 2,
      data: new Uint8ClampedArray([
        200, 30, 60, 255, 200, 30, 60, 255,
        200, 30, 60, 255, 200, 30, 60, 255,
      ]),
    };

    const bytes = await renderQrPdf("https://stallco.de/jordan", {
      sizeInches: 4,
      label: "framed",
      logo: { image: logo, areaFraction: ONESHOT_LOGO_AREA },
    });
    const pdf = new TextDecoder("latin1").decode(bytes);

    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Im1 Do");
    expect(pdf).toContain(" re f");
    expect(pdf).toContain("/MediaBox [0 0 288 324]");
  });

  it("bounds the PDF payload for a maximum-dimension logo", async () => {
    const side = 1024;
    const data = new Uint8ClampedArray(side * side * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = (i / 4) % 251;
      data[i + 1] = Math.floor(i / (side * 4)) % 239;
      data[i + 2] = 127;
      data[i + 3] = 255;
    }

    const bytes = await renderQrPdf("https://stallco.de/jordan", {
      sizeInches: 6,
      label: "framed",
      logo: { image: { width: side, height: side, data }, areaFraction: ONESHOT_LOGO_AREA },
    });

    const pdf = new TextDecoder("latin1").decode(bytes);
    expect(pdf).toContain("/Width 1024 /Height 1024");
    expect(pdf).toContain("/Filter /FlateDecode");
    expect(bytes.length).toBeLessThan(750_000);
  });
});

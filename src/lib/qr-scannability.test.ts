import { describe, it, expect } from "vitest";
import jsQR from "jsqr";
import { decode } from "fast-png";
import { renderQrPng } from "./qr-png";
import { qrMatrix } from "./qr-matrix";
import { moduleSizeMm, moduleSizeOk } from "./print-qa";
import { STYLES } from "./styles";

// THE MATRIX — the brand guarantee made executable.
//
// "Every styled code we let you download has been verified scannable before you
// ever see the download button." This suite renders the ACTUAL shipped PNG for
// every registry style at every offered print size, runs it through a print +
// camera-capture simulation, and asserts it decodes back to the exact payload.
// If a (style, size) can't be shipped scannably it must be REJECTED by the
// module-size floor (a 422 at runtime) — never shipped broken. The style/size
// loses, not the guarantee.

const SIZES_IN = [1, 2, 4, 6, 12] as const;

// A phone camera frames the whole code at a roughly fixed sensor resolution no
// matter how large the print is — you just stand further back. So we downscale
// each render to ~40% (the small-print stress from print-qa item 3e) but never
// above a realistic ~500px capture, then grayscale it before decoding. The 40%
// factor is the hard case at small sizes; the cap keeps large prints honest
// (jsQR — and real optics — never see a 12" poster at 3600px).
const CAPTURE_MAX_PX = 500;
const DOWNSCALE = 0.4;

function downscaleGray(rgba: Uint8Array, w: number, h: number, target: number) {
  const out = new Uint8ClampedArray(target * target * 4);
  const s = w / target;
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      const x0 = Math.floor(x * s), x1 = Math.max(x0 + 1, Math.floor((x + 1) * s));
      const y0 = Math.floor(y * s), y1 = Math.max(y0 + 1, Math.floor((y + 1) * s));
      let sum = 0, n = 0;
      for (let yy = y0; yy < Math.min(h, y1); yy++) {
        for (let xx = x0; xx < Math.min(w, x1); xx++) {
          const i = (yy * w + xx) * 4;
          sum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          n++;
        }
      }
      const g = n ? Math.round(sum / n) : 255;
      const o = (y * target + x) * 4;
      out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255;
    }
  }
  return out;
}

async function printSimDecode(target: string, style: (typeof STYLES)[number], inches: number): Promise<string | undefined> {
  const png = await renderQrPng(target, inches, style);
  const img = decode(png) as unknown as { width: number; height: number; data: Uint8Array };
  const factor = Math.min(DOWNSCALE, CAPTURE_MAX_PX / img.width);
  const t = Math.max(1, Math.round(img.width * factor));
  const gray = downscaleGray(img.data, img.width, img.height, t);
  return jsQR(gray, t, t)?.data;
}

// Two representative payloads: a full-length booth slug (denser matrix) and a
// short one (sparser). The guarantee has to hold across the payloads real
// vendors generate, not one lucky string.
const TARGETS = [
  "https://stallco.de/jordans-candle-co",
  "https://stallco.de/ab",
];

describe("scannability matrix — every shippable style × size decodes", () => {
  for (const target of TARGETS) {
    const size = qrMatrix(target).size;
    for (const style of STYLES) {
      for (const inches of SIZES_IN) {
        const admissible = moduleSizeOk(size, inches, style.moduleShape);
        it(`${style.id}/${style.moduleShape} @ ${inches}in [${target.length}ch]`, async () => {
          if (!admissible) {
            // Below the per-shape module-size floor: the runtime returns 422 and we
            // never ship it, so there is nothing to scan. Pin the boundary.
            expect(moduleSizeMm(size, inches)).toBeLessThan(
              style.moduleShape === "dots" ? 1.0 : 0.6
            );
            return;
          }
          expect(await printSimDecode(target, style, inches)).toBe(target);
        });
      }
    }
  }
});

describe("scannability matrix — no style is un-shippable", () => {
  // Every style must ship AND survive the capture simulation at a realistic booth
  // print size (4in), for the dense payload. Guards against a style that only ever
  // decodes on a poster.
  const target = TARGETS[0];
  const size = qrMatrix(target).size;
  for (const style of STYLES) {
    it(`${style.id} ships + scans at 4in`, async () => {
      expect(moduleSizeOk(size, 4, style.moduleShape)).toBe(true);
      expect(await printSimDecode(target, style, 4)).toBe(target);
    });
  }
});

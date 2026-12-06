// Dual-decoder verification matrix for logo-embedded QR — the moat.
//
// WHY node, not the workers pool: zxing-wasm instantiates a ~1MB WASM module by
// resolving it relative to its package (Node file URL). That does not load inside
// the @cloudflare/vitest-pool-workers (workerd) runtime, so per the research doc
// (docs/research/artistic-qr.md §5) the second decoder runs in a plain-node vitest
// project. jsQR runs in both; the Worker request path stays jsQR-only. This file
// is matched only by the `node` project in vitest.config.ts (**/*.node.test.ts).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { decode as decodePng } from "fast-png";
import jsQR from "jsqr";
import { readBarcodes } from "zxing-wasm/reader";
import { chromium, type Browser } from "@playwright/test";
import { qrMatrix } from "./qr-matrix";
import { renderQrPng } from "./qr-png";
import { renderQrPdf } from "./qr-pdf";
import { getStyle } from "./styles";
import { LogoBudgetError, type RgbaImage } from "./qr-logo";

const TARGET = "https://stallco.de/jordans-candle-co"; // 17-char slug -> V5 (37x37)

// Worst-case logo: a fully-opaque dark square. Content-independent guarantee — if
// this decodes, a real (mostly-transparent) vendor logo only does better.
function darkLogo(px = 160): RgbaImage {
  const data = new Uint8ClampedArray(px * px * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 20; data[i + 1] = 24; data[i + 2] = 60; data[i + 3] = 255;
  }
  return { data, width: px, height: px };
}

// A real scanner never captures a 6in print at its full 1800px print resolution —
// the phone framing downsamples to a few px/module. Decode at that scan-realistic
// resolution (research §5's downscale condition): box-average the print raster down
// to ~<=640px. This also normalizes 2/4/6in (same matrix, different print scale) and
// avoids jsQR's known fragility on huge sparse (dotted) images at native DPI.
function decodePngScanRealistic(png: Uint8Array): { data: Uint8ClampedArray; width: number; height: number } {
  const img = decodePng(png) as unknown as { data: Uint8Array | Uint8ClampedArray; width: number; height: number; channels: number };
  const src = new Uint8ClampedArray(img.width * img.height * 4);
  for (let p = 0; p < img.width * img.height; p++) {
    const si = p * img.channels, di = p * 4;
    src[di] = img.data[si];
    src[di + 1] = img.channels === 1 ? img.data[si] : img.data[si + 1];
    src[di + 2] = img.channels === 1 ? img.data[si] : img.data[si + 2];
    src[di + 3] = img.channels === 2 || img.channels === 4 ? img.data[si + img.channels - 1] : 255;
  }
  const f = Math.max(1, Math.round(img.width / 640));
  if (f === 1) return { data: src, width: img.width, height: img.height };
  const w = Math.floor(img.width / f), h = Math.floor(img.height / f);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) {
          const si = (((y * f + dy) * img.width) + (x * f + dx)) * 4;
          r += src[si]; g += src[si + 1]; b += src[si + 2]; a += src[si + 3];
        }
      }
      const n = f * f, di = (y * w + x) * 4;
      out[di] = r / n; out[di + 1] = g / n; out[di + 2] = b / n; out[di + 3] = a / n;
    }
  }
  return { data: out, width: w, height: h };
}

function jsqrDecode(img: { data: Uint8ClampedArray; width: number; height: number }): string | null {
  return jsQR(img.data, img.width, img.height)?.data ?? null;
}

async function zxingDecode(img: { data: Uint8ClampedArray; width: number; height: number }): Promise<string | null> {
  // zxing-wasm accepts a plain {data,width,height} at runtime; its TS type wants a
  // full ImageData (colorSpace), so cast.
  const res = await readBarcodes(img as unknown as ImageData, { formats: ["QRCode"] });
  return res[0]?.text ?? null;
}

let browser: Browser | undefined;

beforeAll(async () => {
  // System Chrome first: rasterizePdf needs a built-in PDF viewer, and
  // Playwright's bundled headless shell has none (the embed renders blank and
  // the three PDF cases fail on any machine with `playwright install` run).
  browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
}, 60_000); // a loaded CI runner took over the default 10 s to start Chrome

afterAll(async () => {
  await browser?.close();
});

async function rasterizePdf(pdf: Uint8Array): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const page = await browser!.newPage({ viewport: { width: 900, height: 1000 } });
  await page.setContent(
    `<style>html,body{margin:0;background:white}embed{display:block;width:900px;height:1000px}</style>` +
    `<embed type="application/pdf" src="data:application/pdf;base64,${Buffer.from(pdf).toString("base64")}">`,
  );
  let rgba: ReturnType<typeof decodePngScanRealistic> | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    await page.waitForTimeout(200);
    rgba = decodePngScanRealistic(await page.screenshot());
    if (jsqrDecode(rgba)) break;
  }
  await page.close();
  return rgba!;
}

const STYLES = ["plain", "midnight", "forest", "ink"] as const;
const SIZES = [2, 4, 6] as const;
// 6% area is within the deterministic budget on V3-V5 (an honest ~24%-of-width
// logo). The folklore sizes below it exercise the REFUSAL path — the rigorous
// per-codeword counter rejects them because boundary codewords count as fully
// damaged (docs/research/artistic-qr.md §2.4).
const ACCEPTED = 0.06;
const FOLKLORE = [0.12, 0.18, 0.25] as const;

describe("logo-embed dual-decode matrix (jsQR + zxing-cpp)", () => {
  // Sanity: the base symbol version we reason about.
  it("target is V5", () => {
    expect((qrMatrix(TARGET).size - 17) / 4).toBe(5);
  });

  for (const styleId of STYLES) {
    for (const size of SIZES) {
      it(`${styleId} @ ${size}in, ${ACCEPTED * 100}% logo: BOTH decoders read the URL`, async () => {
        const png = await renderQrPng(TARGET, size, getStyle(styleId), { image: darkLogo(), areaFraction: ACCEPTED });
        const rgba = decodePngScanRealistic(png);
        expect(jsqrDecode(rgba)).toBe(TARGET);
        expect(await zxingDecode(rgba)).toBe(TARGET);
      });
    }
  }

  for (const size of SIZES) {
    it(`logo PDF @ ${size}in: rasterized page passes BOTH decoders`, async () => {
      const pdf = await renderQrPdf(TARGET, {
        sizeInches: size,
        label: "framed",
        style: getStyle("plain"),
        logo: { image: darkLogo(), areaFraction: ACCEPTED },
      });
      const rgba = await rasterizePdf(pdf);
      expect(jsqrDecode(rgba)).toBe(TARGET);
      expect(await zxingDecode(rgba)).toBe(TARGET);
    });
  }

  // The moat: folklore-sized logos are either verified by BOTH decoders or refused
  // by the budget math. Never "rendered and hope."
  for (const styleId of STYLES) {
    for (const frac of FOLKLORE) {
      it(`${styleId} @ ${frac * 100}% logo: dual-decodes OR is refused by budget math`, async () => {
        let png: Uint8Array;
        try {
          png = await renderQrPng(TARGET, 4, getStyle(styleId), { image: darkLogo(), areaFraction: frac });
        } catch (e) {
          expect(e).toBeInstanceOf(LogoBudgetError); // acceptable outcome
          return;
        }
        const rgba = decodePngScanRealistic(png);
        expect(jsqrDecode(rgba)).toBe(TARGET);
        expect(await zxingDecode(rgba)).toBe(TARGET);
      });
    }
  }

  it("REFUSES an oversized logo before rendering (proves the refusal path)", async () => {
    await expect(renderQrPng(TARGET, 4, getStyle("plain"), { image: darkLogo(), areaFraction: 0.45 })).rejects.toBeInstanceOf(
      LogoBudgetError,
    );
  });
});

import { describe, it, expect } from "vitest";
import { qrMatrix } from "./qr-matrix";
import { encode as encodePng } from "fast-png";
import {
  qrVersion,
  qrDataCodewordCount,
  correctableCodewords,
  centeredLogoWindow,
  isProtectedModule,
  logoBudget,
  planLogoBox,
  LogoBudgetError,
  validatePngLogo,
  LogoUploadError,
  MAX_LOGO_BYTES,
} from "./qr-logo";

// Deterministic version targeting: target = "https://stallco.de/" (19 chars) + slug.
// slug 3 -> 22 chars -> V3 (29); slug 10 -> 29 -> V4 (33); slug 25 -> 44 -> V5 (37).
const url = (slugLen: number) => "https://stallco.de/" + "x".repeat(slugLen);
const V3 = qrMatrix(url(3));
const V4 = qrMatrix(url(10));
const V5 = qrMatrix(url(25));

describe("placement replay correctness", () => {
  // The load-bearing invariant: replaying ISO codeword placement must land exactly
  // as many data bits as the version's total (data+EC) codewords account for. If
  // the function-pattern mask or the zigzag is off by one module, this breaks.
  it("counts data codewords equal to the ISO total per version", () => {
    expect(qrVersion(V3.size)).toBe(3);
    expect(qrVersion(V4.size)).toBe(4);
    expect(qrVersion(V5.size)).toBe(5);
    expect(qrDataCodewordCount(V3)).toBe(70);
    expect(qrDataCodewordCount(V4)).toBe(100);
    expect(qrDataCodewordCount(V5)).toBe(134);
  });
});

describe("EC budget table (level H)", () => {
  it("matches the ISO correctable-codeword counts", () => {
    expect(correctableCodewords(3, "H")).toBe(22);
    expect(correctableCodewords(4, "H")).toBe(32);
    expect(correctableCodewords(5, "H")).toBe(44);
  });
});

describe("centeredLogoWindow", () => {
  it("centers a square window sized by area fraction", () => {
    const w = centeredLogoWindow(37, 0.1); // side ~ sqrt(.1)*37 ~ 11.7 -> 12
    expect(w.side).toBe(12);
    expect(w.row0).toBe(w.col0);
    expect(w.row1 - w.row0 + 1).toBe(12);
    // centered as evenly as an even box fits an odd grid (12 above, 13 below)
    expect(w.row0).toBe(12);
    expect(w.row1).toBe(23);
  });
});

describe("isProtectedModule", () => {
  it("flags finders, timing, format and the alignment pattern; clears the interior", () => {
    expect(isProtectedModule(0, 0, 33)).toBe(true); // TL finder
    expect(isProtectedModule(6, 12, 33)).toBe(true); // timing row
    expect(isProtectedModule(12, 6, 33)).toBe(true); // timing col
    expect(isProtectedModule(8, 8, 33)).toBe(true); // format corner
    expect(isProtectedModule(26, 26, 33)).toBe(true); // V4 alignment center
    expect(isProtectedModule(15, 15, 33)).toBe(false); // dead-center interior
  });
});

describe("logoBudget", () => {
  it("reports budget math for a small centered window on V5", () => {
    const w = centeredLogoWindow(V5.size, 0.06);
    const b = logoBudget(V5, "H", w);
    expect(b.budgetCodewords).toBe(44);
    expect(b.coveredModules).toBe(w.side * w.side);
    expect(b.damagedCodewords).toBeLessThan(b.budgetCodewords);
    expect(b.touchesProtected).toBe(false);
    // A ~10%-area logo on a short-URL V5 leaves comfortable margin.
    expect(b.marginPct).toBeGreaterThanOrEqual(0.4);
  });
});

describe("planLogoBox — the guarantee gate", () => {
  it("accepts a small logo and returns the budget verdict", () => {
    const b = planLogoBox(V5, "H", 0.06);
    expect(b.marginPct).toBeGreaterThanOrEqual(0.4);
  });

  it("REFUSES a logo that eats too much EC budget (margin path)", () => {
    // ~18% area on V4 clears every protected region but blows the 40% margin.
    expect(() => planLogoBox(V4, "H", 0.18)).toThrow(LogoBudgetError);
    try {
      planLogoBox(V4, "H", 0.18);
    } catch (e) {
      expect((e as LogoBudgetError).code).toBe("margin");
    }
  });

  it("REFUSES a logo that overlaps a protected region (structural path)", () => {
    // A 50%-area centered box swallows timing row 6 and the alignment pattern.
    try {
      planLogoBox(V4, "H", 0.5);
      throw new Error("should have refused");
    } catch (e) {
      expect(e).toBeInstanceOf(LogoBudgetError);
      expect((e as LogoBudgetError).code).toBe("protected");
    }
  });
});

describe("validatePngLogo — hostile upload gate", () => {
  const realPng = (w = 8, h = 8): Uint8Array => {
    const data = new Uint8Array(w * h * 4).fill(200);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return encodePng({ width: w, height: h, data, channels: 4 });
  };

  it("accepts a real PNG and returns an RGBA image", () => {
    const img = validatePngLogo(realPng(8, 8));
    expect(img.width).toBe(8);
    expect(img.height).toBe(8);
    expect(img.data.length).toBe(8 * 8 * 4);
  });

  it("rejects bytes without the PNG magic (a spoofed content-type)", () => {
    const jpegish = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 1, 2, 3]);
    expect(() => validatePngLogo(jpegish)).toThrow(LogoUploadError);
  });

  it("rejects an empty body", () => {
    expect(() => validatePngLogo(new Uint8Array(0))).toThrow(LogoUploadError);
  });

  it("rejects a body over the size cap", () => {
    const big = new Uint8Array(MAX_LOGO_BYTES + 1);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(() => validatePngLogo(big)).toThrow(LogoUploadError);
  });

  it("rejects a PNG-magic body that is not decodable PNG", () => {
    const fakePng = new Uint8Array(64);
    fakePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(() => validatePngLogo(fakePng)).toThrow(LogoUploadError);
  });
});

// Train review: dimensions must be rejected from the IHDR BEFORE decompression.
describe("validatePngLogo — IHDR pre-decode guard", () => {
  it("rejects oversized declared dimensions without attempting a full decode", () => {
    const fake = new Uint8Array(64);
    fake.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // magic
    // IHDR length+type at 8..16, then width/height big-endian
    fake.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    fake.set([0x00, 0x0f, 0x42, 0x40], 16); // width 1,000,000
    fake.set([0x00, 0x0f, 0x42, 0x40], 20); // height 1,000,000
    expect(() => validatePngLogo(fake)).toThrow(/dimensions out of range/);
  });
});

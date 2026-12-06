import jsQR from "jsqr";
import { qrMatrix, QUIET_MODULES, MIN_MODULE_MM } from "./qr-matrix";
import { rasterize } from "./qr-raster";
import type { QrStyle, RGB, ModuleShape } from "./styles";
import { planLogoBox, stampLogo, type RgbaImage } from "./qr-logo";

const MM_PER_INCH = 25.4;

// Dotted modules carry ~88% of a square's ink and jsQR samples their centres, so
// they need physically bigger modules than squares to survive small print + a
// phone-camera downscale. Empirically dots want ≥12px/module (≈1.0mm at 300dpi);
// squares/rounded clear the 0.6mm floor. The registry's print-simulation suite is
// what pins these numbers — raise the floor if a shape ever fails it.
const SHAPED_MIN_MODULE_MM: Record<ModuleShape, number> = {
  square: MIN_MODULE_MM,
  rounded: MIN_MODULE_MM,
  dots: 1.0,
};

// Blocking decode gate: rasterize the QR (8px/module is ample for jsQR) and confirm
// it reads back the exact URL. Catches contrast/quiet-zone/rendering regressions.
// NOTE: validates the PNG-path raster only, NOT the PDF vector geometry (covered by
// qrModuleRects unit tests in qr-pdf.test.ts). Plan 3 extends this to decode
// the composited styled output.
export function decodeMatches(url: string): boolean {
  const m = qrMatrix(url);
  const { data, side } = rasterize(m, 8);
  const decoded = jsQR(data, side, side);
  return decoded?.data === url;
}

export function moduleSizeMm(matrixSize: number, sizeInches: number): number {
  const totalModules = matrixSize + QUIET_MODULES * 2;
  return (sizeInches * MM_PER_INCH) / totalModules;
}

export function moduleSizeOk(matrixSize: number, sizeInches: number, shape: ModuleShape = "square"): boolean {
  return moduleSizeMm(matrixSize, sizeInches) >= SHAPED_MIN_MODULE_MM[shape];
}

// Exported so styles.ts can reuse the exact same math for the arbitrary-color
// path ("My colors") instead of re-deriving it — see isValidQrColorPair.
export function relLuminance([r, g, b]: RGB): number {
  const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(a: RGB, b: RGB): number {
  const la = relLuminance(a), lb = relLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export function contrastOk(style: QrStyle): boolean {
  const floor = 4.5;
  if (contrastRatio(style.dark, style.light) < floor) return false;
  if (style.gradientBottom && contrastRatio(style.gradientBottom, style.light) < floor) return false;
  return true;
}

export function decodeMatchesStyle(url: string, style: QrStyle): boolean {
  const m = qrMatrix(url);
  // Squares/rounded read back at 8px/module; dots sample poorly below 12px (their
  // ink sits only at the module centre). Gate each shape at a resolution it can
  // actually clear — the per-shape module-size floor guarantees the shipped print
  // is at least this dense, so passing here means the download will scan.
  const px = style.moduleShape === "dots" ? 12 : 8;
  const { data, side } = rasterize(m, px, style);
  const decoded = jsQR(data, side, side);
  return decoded?.data === url;
}

// One-shot "My logo" (plan-feat-look-step.md Task 4): the founder invariant demands
// an ACTUAL pixel decode of the logo-composited raster, not just the deterministic
// EC-margin math (planLogoBox) — a box that survives the margin check is merely
// "should scan", this proves it does. Reuses the same reduced-resolution raster as
// decodeMatchesStyle (a cheap, sufficient proxy for the real print density).
// Throws LogoBudgetError (via planLogoBox) if the box can't be guaranteed at all —
// callers already handle that error for the no-decode budget check elsewhere.
export function decodeMatchesStyleWithLogo(
  url: string,
  style: QrStyle | undefined,
  logo: RgbaImage,
  areaFraction: number
): boolean {
  const m = qrMatrix(url);
  const px = style?.moduleShape === "dots" ? 12 : 8;
  const raster = rasterize(m, px, style);
  const budget = planLogoBox(m, style?.ecLevel ?? "H", areaFraction);
  stampLogo(raster, m.size, budget.window, logo, style?.light ?? [255, 255, 255]);
  const decoded = jsQR(raster.data, raster.side, raster.side);
  return decoded?.data === url;
}

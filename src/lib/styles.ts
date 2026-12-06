import { contrastRatio, relLuminance } from "./print-qa";

export type RGB = readonly [number, number, number];

// The two style axes. Module rendering shapes the DATA modules only — finder
// patterns always stay conventional squares (see qr-raster / qr-pdf / qr), which
// is what scanners lock onto. EC level is declared per style; the whole registry
// renders at ECC-H today (qrMatrix), the safest level, so every declaration is met
// or exceeded. The registry test enforces that any non-square style stays at Q or H.
export type ModuleShape = "square" | "rounded" | "dots";
export type EcLevel = "L" | "M" | "Q" | "H";

export interface QrStyle {
  id: string;
  name: string;
  free: boolean;
  dark: RGB;
  light: RGB;
  moduleShape: ModuleShape;
  ecLevel: EcLevel;
  gradientBottom?: RGB;
  kind?: "color" | "canvas";
  // Marketing hero surfaces only: SDF-rounded finder eyes (decode-gated in
  // qr-hero.test.ts, physically scan-proven 2026-07-17). Vendor print styles
  // never set this — their finders stay conventional squares.
  finderShape?: "square" | "rounded";
}

// Curated registry: two axes (moduleShape × palette), dark-on-light only, every
// palette contrast-verified (≥4.0 WCAG, enforced 4.5 by contrastOk) and decode-
// verified through its own shape by the scannability suite. 'plain' is the free
// default. Palette names are the vendor-facing labels.
export const STYLES: QrStyle[] = [
  { id: "plain",    name: "Plain",       free: true,  moduleShape: "square",  ecLevel: "H", dark: [0, 0, 0],     light: [255, 255, 255] },
  { id: "midnight", name: "Midnight",    free: false, moduleShape: "square",  ecLevel: "H", dark: [26, 43, 74],  light: [250, 246, 237] },
  { id: "rust",     name: "Rust",        free: false, moduleShape: "square",  ecLevel: "H", dark: [120, 50, 28], light: [250, 244, 236] },
  { id: "forest",   name: "Forest",      free: false, moduleShape: "rounded", ecLevel: "H", dark: [22, 61, 47],  light: [244, 247, 240] },
  { id: "espresso", name: "Espresso",    free: false, moduleShape: "rounded", ecLevel: "H", dark: [54, 38, 30],  light: [245, 238, 228] },
  { id: "sunset",   name: "Sunset",      free: false, moduleShape: "rounded", ecLevel: "H", dark: [122, 30, 58], light: [255, 248, 240], gradientBottom: [160, 70, 28] },
  { id: "ocean",    name: "Ocean",       free: false, moduleShape: "rounded", ecLevel: "H", dark: [12, 52, 92],  light: [240, 248, 252], gradientBottom: [18, 110, 120] },
  { id: "plum",     name: "Plum Dusk",   free: false, moduleShape: "rounded", ecLevel: "H", dark: [58, 28, 84],  light: [248, 244, 252], gradientBottom: [120, 40, 110] },
  { id: "berry",    name: "Berry",       free: false, moduleShape: "dots",    ecLevel: "H", dark: [92, 27, 64],  light: [250, 239, 244] },
  { id: "ink",      name: "Indigo Ink",  free: false, moduleShape: "dots",    ecLevel: "H", dark: [33, 33, 92],  light: [255, 255, 255] },
  { id: "slate",    name: "Slate",       free: false, moduleShape: "dots",    ecLevel: "H", dark: [40, 48, 56],  light: [236, 240, 243] },
];

const BY_ID = new Map(STYLES.map((s) => [s.id, s]));
export function getStyle(id: string): QrStyle { return BY_ID.get(id) ?? BY_ID.get("plain")!; }
export function isFreeStyle(id: string): boolean { return getStyle(id).free; }

// Finder patterns occupy the three 7×7 corners (top-left, top-right, bottom-left).
// Vendor styles render them as solid high-contrast squares regardless of module
// shape — scanners lock onto the finder geometry. The single exception is
// finderShape:"rounded" (hero surfaces), whose SDF eyes are decode-gated
// separately in qr-hero.test.ts.
export function isFinderModule(row: number, col: number, size: number): boolean {
  const inTL = row < 7 && col < 7;
  const inTR = row < 7 && col >= size - 7;
  const inBL = row >= size - 7 && col < 7;
  return inTL || inTR || inBL;
}

// "My colors" (Task 4 UI): a buyer-picked arbitrary #rrggbb dark/light pair,
// gated to the exact same physical floor as every curated STYLES entry (see
// "registry entry gates" above) — reuses print-qa's own contrast math rather
// than re-deriving it. dark-on-light polarity is required in addition to raw
// contrast: the printed sheet is always white paper, so the darker color must
// actually BE the ink, not the background.
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function hexToRgb(hex: string): RGB {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

export function isValidQrColorPair(dark: unknown, light: unknown): boolean {
  if (typeof dark !== "string" || typeof light !== "string") return false;
  if (!HEX_RE.test(dark) || !HEX_RE.test(light)) return false;
  const d = hexToRgb(dark);
  const l = hexToRgb(light);
  if (contrastRatio(d, l) < 4.5) return false;
  return relLuminance(d) < relLuminance(l);
}

// Pure factory — callers (checkout.ts, the oneshot preview route) MUST validate
// with isValidQrColorPair first; this does not re-check. Square modules + ECC-H,
// same as 'plain': the safest, most decode-tolerant combination, appropriate for
// a pair the vendor picked without the registry's own curation.
export function customStyle(darkHex: string, lightHex: string): QrStyle {
  return {
    id: "custom",
    name: "Custom",
    free: false,
    moduleShape: "square",
    ecLevel: "H",
    dark: hexToRgb(darkHex),
    light: hexToRgb(lightHex),
  };
}

// Landing-hero styles (Cascadia brand, docs/brand.md) — NOT vendor-selectable,
// so they live outside STYLES. Dark theme is gold-on-green (inverted polarity;
// physically scan-proven on iPhone 2026-07-17). Light theme uses deep golds so
// the module/background contrast clears the 4.5:1 print-qa floor.
export const HERO_DARK: QrStyle = {
  id: "hero-dark", name: "Cascadia Hero (dark)", free: true,
  moduleShape: "dots", ecLevel: "H", finderShape: "rounded",
  dark: [240, 192, 64], gradientBottom: [216, 160, 48], light: [26, 46, 34],
};
export const HERO_LIGHT: QrStyle = {
  id: "hero-light", name: "Cascadia Hero (light)", free: true,
  moduleShape: "dots", ecLevel: "H", finderShape: "rounded",
  dark: [107, 80, 16], gradientBottom: [138, 103, 21], light: [251, 252, 246],
};

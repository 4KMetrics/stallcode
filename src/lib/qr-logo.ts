import { decode as decodePng } from "fast-png";
import type { QrMatrix } from "./qr-matrix";
import type { EcLevel, RGB } from "./styles";

// Tier A of the artistic-QR ladder (docs/research/artistic-qr.md): a vendor logo
// fused into the CENTER of their code, guaranteed to scan by construction. This
// module is the deterministic damage counter — it maps the logo footprint to the
// exact QR codewords it corrupts and refuses any box that leaves too little
// Reed-Solomon margin, BEFORE anything is rendered. The decode gate (print-qa)
// then verifies the actual pixels end-to-end.

export interface LogoWindow {
  row0: number;
  col0: number;
  row1: number; // inclusive
  col1: number; // inclusive
  side: number; // in modules
}

export interface LogoBudget {
  version: number;
  side: number;
  window: LogoWindow;
  coveredModules: number;   // total modules the box covers
  coveredDark: number;      // dark modules under the box (the corrupted ones)
  damagedCodewords: number; // DISTINCT codewords with >=1 corrupted module
  budgetCodewords: number;  // total correctable codewords (sum of per-block t)
  marginPct: number;        // (budget - damaged) / budget
  touchesProtected: boolean;
}

export type LogoRefusal = "protected" | "margin";

export class LogoBudgetError extends Error {
  code: LogoRefusal;
  constructor(message: string, code: LogoRefusal) {
    super(message);
    this.name = "LogoBudgetError";
    this.code = code;
  }
}

// Keep >=40% of the EC budget for the real world (print damage, glare, dirt). The
// research rule of thumb is "spend <= half the budget on art"; 40% margin is that,
// slightly relaxed, and every accepted box is still decode-verified afterwards.
export const MARGIN_FLOOR = 0.4;

export function qrVersion(size: number): number {
  return (size - 17) / 4;
}

// Total correctable codewords at level H (= total EC codewords / 2, since every
// block's EC-per-block is even for these versions). Covers V1-V6 — our payloads
// are V3-V5 and version-bumping tops out at V6 (still >0.6mm modules at 2in).
// ponytail: level H only — every StallCode style ships at H (see styles.ts). Add
// L/M/Q rows here if a lower-EC style is ever introduced.
const CORRECTABLE_H: Record<number, number> = { 1: 8, 2: 14, 3: 22, 4: 32, 5: 44, 6: 56 };

export function correctableCodewords(version: number, ec: EcLevel): number {
  if (ec !== "H") {
    throw new LogoBudgetError(`logo budget only computed for EC level H, got ${ec}`, "margin");
  }
  const t = CORRECTABLE_H[version];
  if (t === undefined) {
    throw new LogoBudgetError(`unsupported QR version ${version} for logo embedding`, "margin");
  }
  return t;
}

// Second (interior) alignment-pattern coordinate per version. V2-V6 each have a
// single interior alignment pattern (the other three combos overlap finders), at
// (a, a). V1 has none.
const ALIGN_INTERIOR: Record<number, number> = { 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 };

// Function-pattern / reserved modules that NO error-correction budget protects
// (finders+separators, timing, format info both copies, the interior alignment
// pattern, and the dark module which falls inside the format strip). Any logo
// overlap here is an automatic refusal — these are needed before decoding starts.
export function isProtectedModule(row: number, col: number, size: number): boolean {
  // Finder patterns + 1-module separators: 8x8 at three corners.
  if (row < 8 && col < 8) return true;
  if (row < 8 && col >= size - 8) return true;
  if (row >= size - 8 && col < 8) return true;
  // Timing patterns.
  if (row === 6 || col === 6) return true;
  // Format info (both copies) + dark module: col 8 and row 8 near the finders.
  if (col === 8 && (row < 9 || row >= size - 8)) return true;
  if (row === 8 && (col < 9 || col >= size - 8)) return true;
  // Interior alignment pattern (5x5 centered on the version's coordinate).
  const a = ALIGN_INTERIOR[qrVersion(size)];
  if (a !== undefined && Math.abs(row - a) <= 2 && Math.abs(col - a) <= 2) return true;
  return false;
}

// Replay the ISO/IEC 18004 codeword placement: two-module-wide columns snaking
// up then down, right to left, skipping the timing column, laying data bits into
// every non-function module. Returns codewordIndex per module (-1 for function
// modules). bit N belongs to codeword N>>3; blocks are interleaved so a compact
// logo splat spreads its damage round-robin across blocks (favorable for RS).
function codewordIndexMap(m: QrMatrix): { map: Int32Array; dataCodewords: number } {
  const size = m.size;
  const map = new Int32Array(size * size).fill(-1);
  let bit = 0;
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--; // skip the vertical timing column
    for (let i = 0; i < size; i++) {
      const row = up ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = col - j;
        if (isProtectedModule(row, c, size)) continue;
        map[row * size + c] = bit >> 3;
        bit++;
      }
    }
    up = !up;
  }
  return { map, dataCodewords: bit >> 3 };
}

export function qrDataCodewordCount(m: QrMatrix): number {
  return codewordIndexMap(m).dataCodewords;
}

// The largest centered square that fits an area fraction of the symbol.
export function centeredLogoWindow(size: number, areaFraction: number): LogoWindow {
  const side = Math.round(Math.sqrt(areaFraction) * size);
  const start = Math.floor((size - side) / 2);
  return { row0: start, col0: start, row1: start + side - 1, col1: start + side - 1, side };
}

// The deterministic damage counter. We knock the whole window out to light and
// composite an ARBITRARY vendor logo into it — so the guarantee must be
// logo-content-independent: assume EVERY data module under the box is corrupted
// (a dark logo can flip a would-be-light module too), and count the DISTINCT
// codewords those modules belong to. RS must reconstruct all of them from the
// untouched surrounding modules. coveredDark is reported for insight only.
export function logoBudget(m: QrMatrix, ec: EcLevel, window: LogoWindow): LogoBudget {
  const size = m.size;
  const version = qrVersion(size);
  const { map } = codewordIndexMap(m);
  const damaged = new Set<number>();
  let covered = 0;
  let coveredDark = 0;
  let touchesProtected = false;
  for (let r = window.row0; r <= window.row1; r++) {
    for (let c = window.col0; c <= window.col1; c++) {
      covered++;
      if (isProtectedModule(r, c, size)) touchesProtected = true;
      if (m.isDark(r, c)) coveredDark++;
      const cw = map[r * size + c];
      if (cw >= 0) damaged.add(cw);
    }
  }
  const budget = correctableCodewords(version, ec);
  const marginPct = (budget - damaged.size) / budget;
  return {
    version,
    side: window.side,
    window,
    coveredModules: covered,
    coveredDark,
    damagedCodewords: damaged.size,
    budgetCodewords: budget,
    marginPct,
    touchesProtected,
  };
}

// The guarantee gate: compute the centered logo box for the requested area
// fraction and REFUSE (typed) if it touches a protected region or leaves < 40%
// EC margin. Only boxes that survive this ever reach the renderer + decode gate.
export function planLogoBox(m: QrMatrix, ec: EcLevel, areaFraction: number): LogoBudget {
  const window = centeredLogoWindow(m.size, areaFraction);
  const b = logoBudget(m, ec, window);
  if (b.touchesProtected) {
    throw new LogoBudgetError(
      "logo overlaps a protected QR region (finder / timing / alignment / format) — no error-correction budget protects it",
      "protected",
    );
  }
  if (b.marginPct < MARGIN_FLOOR) {
    throw new LogoBudgetError(
      `logo too large for a guaranteed scan — it would corrupt ${b.damagedCodewords}/${b.budgetCodewords} correctable codewords (${Math.round(
        b.marginPct * 100,
      )}% margin, need >= ${Math.round(MARGIN_FLOOR * 100)}%). Try a smaller logo.`,
      "margin",
    );
  }
  return b;
}

// ---- Hostile upload validation -------------------------------------------
// Vendor-uploaded logo bytes are untrusted. Sniff the PNG magic (content-type is
// spoofable), cap size + dimensions, and actually decode via fast-png in a
// try/catch — anything that isn't a real, sane PNG is rejected before it can
// reach KV or the renderer.

export const MAX_LOGO_BYTES = 512 * 1024; // 512KB
export const MAX_LOGO_DIM = 1024;

// One-shot "My logo" (plan-feat-look-step.md Task 4): anonymous, pre-purchase logo
// uploads live under this R2 (env.QR_ASSETS) prefix, keyed by a fresh uuid — never
// anything client-suppliable, so a request can never read/overwrite another
// upload. Fixed embed area (no client-side size control, unlike the dashboard's
// slug-scoped ?logo_area=): 0.06 mirrors the dashboard's own DEFAULT_LOGO_AREA
// (src/pages/api/qr.ts) — an honest ~24%-of-width logo that clears the >=40% EC
// margin on typical short urls.
export const ONESHOT_LOGO_PREFIX = "oneshot-pending/";
export const ONESHOT_LOGO_AREA = 0.06;
const ONESHOT_LOGO_KEY_RE = /^oneshot-pending\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
export function isOneshotLogoKey(key: unknown): key is string {
  return typeof key === "string" && ONESHOT_LOGO_KEY_RE.test(key);
}
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export class LogoUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogoUploadError";
  }
}

export function validatePngLogo(bytes: Uint8Array): RgbaImage {
  if (bytes.length === 0) throw new LogoUploadError("empty upload");
  if (bytes.length > MAX_LOGO_BYTES) {
    throw new LogoUploadError(`logo too large (${bytes.length} bytes, max ${MAX_LOGO_BYTES})`);
  }
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) throw new LogoUploadError("not a PNG (bad magic bytes)");
  }
  // PNG IHDR carries width/height at bytes 16-24 — reject oversized dimensions
  // BEFORE decompression (train review: a 512KB zlib stream can otherwise
  // inflate into an unbounded pixel buffer; the post-decode check ran too late).
  if (bytes.length >= 24) {
    const ihdrW = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const ihdrH = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (ihdrW < 1 || ihdrH < 1 || ihdrW > MAX_LOGO_DIM || ihdrH > MAX_LOGO_DIM) {
      throw new LogoUploadError(`logo dimensions out of range (max ${MAX_LOGO_DIM}x${MAX_LOGO_DIM})`);
    }
  }

  let img: { width: number; height: number; channels: number; depth: number; data: ArrayLike<number>; palette?: number[][] };
  try {
    img = decodePng(bytes) as typeof img;
  } catch {
    throw new LogoUploadError("corrupt or unsupported PNG");
  }
  if (img.width < 1 || img.height < 1 || img.width > MAX_LOGO_DIM || img.height > MAX_LOGO_DIM) {
    throw new LogoUploadError(`logo dimensions out of range (max ${MAX_LOGO_DIM}x${MAX_LOGO_DIM})`);
  }
  return toRgba(img);
}

// Normalize fast-png output (1/2/3/4 channels, 8/16-bit, or indexed+palette) to
// straight 8-bit RGBA.
function toRgba(img: {
  width: number; height: number; channels: number; depth: number; data: ArrayLike<number>; palette?: number[][];
}): RgbaImage {
  const { width, height, channels, depth, data, palette } = img;
  const n = width * height;
  const out = new Uint8ClampedArray(n * 4);
  const shift = depth === 16 ? 8 : 0;
  for (let p = 0; p < n; p++) {
    let r: number, g: number, b: number, a = 255;
    if (palette) {
      const idx = data[p];
      const c = palette[idx] ?? [0, 0, 0];
      r = c[0]; g = c[1]; b = c[2]; a = c[3] ?? 255;
    } else if (channels === 1) {
      r = g = b = data[p] >> shift;
    } else if (channels === 2) {
      r = g = b = data[p * 2] >> shift; a = data[p * 2 + 1] >> shift;
    } else if (channels === 3) {
      r = data[p * 3] >> shift; g = data[p * 3 + 1] >> shift; b = data[p * 3 + 2] >> shift;
    } else {
      r = data[p * 4] >> shift; g = data[p * 4 + 1] >> shift; b = data[p * 4 + 2] >> shift; a = data[p * 4 + 3] >> shift;
    }
    const o = p * 4;
    out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
  }
  return { data: out, width, height };
}

// ---- Rendering helpers (raster) ------------------------------------------
// Kept here (not in qr-raster) so the pure matrix->raster path stays untouched;
// logo compositing is a post-pass over the finished raster.

export interface RgbaImage { data: Uint8ClampedArray; width: number; height: number }

// Knock the approved window out to the style's light color with a thin light
// quiet border, then composite the logo (nearest-neighbour resized to fit) into
// the interior. Deterministic, no network. Mutates the raster in place.
export function stampLogo(
  raster: { data: Uint8ClampedArray; side: number },
  matrixSize: number,
  window: LogoWindow,
  logo: RgbaImage,
  light: RGB,
  quietBorderModules = 1,
): void {
  const totalModules = matrixSize + 8; // QUIET_MODULES * 2
  const px = raster.side / totalModules;
  const { data, side } = raster;

  // Window pixel rect (offset by the 4-module quiet zone).
  const wx0 = Math.round((window.col0 + 4) * px);
  const wy0 = Math.round((window.row0 + 4) * px);
  const wx1 = Math.round((window.col1 + 5) * px); // +1 module past the last col
  const wy1 = Math.round((window.row1 + 5) * px);

  // Knock out the whole window to light.
  for (let y = wy0; y < wy1; y++) {
    for (let x = wx0; x < wx1; x++) {
      const i = (y * side + x) * 4;
      data[i] = light[0]; data[i + 1] = light[1]; data[i + 2] = light[2]; data[i + 3] = 255;
    }
  }

  // Interior box for the logo itself (quiet border kept light around it).
  const bpx = Math.round(quietBorderModules * px);
  const ix0 = wx0 + bpx, iy0 = wy0 + bpx;
  const iw = wx1 - wx0 - 2 * bpx, ih = wy1 - wy0 - 2 * bpx;
  if (iw <= 0 || ih <= 0) return;

  // Fit the logo preserving aspect ratio, centered in the interior box.
  const scale = Math.min(iw / logo.width, ih / logo.height);
  const dw = Math.max(1, Math.round(logo.width * scale));
  const dh = Math.max(1, Math.round(logo.height * scale));
  const ox = ix0 + Math.floor((iw - dw) / 2);
  const oy = iy0 + Math.floor((ih - dh) / 2);

  for (let y = 0; y < dh; y++) {
    const sy = Math.min(logo.height - 1, Math.floor((y / dh) * logo.height));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(logo.width - 1, Math.floor((x / dw) * logo.width));
      const si = (sy * logo.width + sx) * 4;
      const a = logo.data[si + 3] / 255;
      if (a === 0) continue; // transparent -> keep the light knockout showing
      const di = ((oy + y) * side + (ox + x)) * 4;
      // Alpha-composite over the light knockout.
      data[di] = Math.round(logo.data[si] * a + light[0] * (1 - a));
      data[di + 1] = Math.round(logo.data[si + 1] * a + light[1] * (1 - a));
      data[di + 2] = Math.round(logo.data[si + 2] * a + light[2] * (1 - a));
      data[di + 3] = 255;
    }
  }
}

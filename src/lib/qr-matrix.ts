import QRCode from "qrcode";

export const QUIET_MODULES = 4;
export const PRINT_DPI = 300;
export const PRINT_SIZES_IN = [2, 4, 6] as const;
export type PrintSizeIn = (typeof PRINT_SIZES_IN)[number];
export const MIN_MODULE_MM = 0.6;

export interface QrMatrix {
  size: number;
  isDark(row: number, col: number): boolean;
}

// The matrix is deterministic per url and rebuilt several times within a single
// request (the decode-verify, the density check, and the PNG/PDF render each call
// qrMatrix). Memoize so one request pays QRCode.create once, not ~3x — the cheapest
// place to fix it since every caller already routes through here.
// ponytail: clear-at-cap keeps memory bounded over the isolate's lifetime; swap
// for an LRU only if the distinct-target working set per isolate outgrows the cap.
const MATRIX_CAP = 256;
const matrixMemo = new Map<string, QrMatrix>();

export function qrMatrix(url: string): QrMatrix {
  const cached = matrixMemo.get(url);
  if (cached) return cached;
  const qr = QRCode.create(url, { errorCorrectionLevel: "H" });
  const size = qr.modules.size;
  const data = qr.modules.data as unknown as ArrayLike<number>;
  const m: QrMatrix = {
    size,
    isDark(row, col) {
      if (row < 0 || col < 0 || row >= size || col >= size) return false;
      return Boolean(data[row * size + col]);
    },
  };
  if (matrixMemo.size >= MATRIX_CAP) matrixMemo.clear();
  matrixMemo.set(url, m);
  return m;
}

import { DOT_RADIUS } from "./qr-raster";
import { planLogoBox, type RgbaImage } from "./qr-logo";
import { qrMatrix, QUIET_MODULES, type PrintSizeIn, type QrMatrix } from "./qr-matrix";
import { isFinderModule, type QrStyle, type RGB } from "./styles";

export type ScanLabel = "minimal" | "framed" | "arrow";

export interface ModuleRect { x: number; y: number; size: number; finder: boolean; }

// Pure geometry: the bottom-left (PDF origin) positions + size of every dark
// module's rect, given the QR matrix, the module size in points, and the page's
// top y-coordinate. Row 0 maps to the TOP of the QR (highest y). `finder` flags the
// three corner patterns, which always render as solid squares. Exported for testing
// the orientation/offset math without rasterizing the PDF.
export function qrModuleRects(m: QrMatrix, modulePt: number, qrTopY: number): ModuleRect[] {
  const rects: ModuleRect[] = [];
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (!m.isDark(r, c)) continue;
      const x = (c + QUIET_MODULES) * modulePt;
      const y = qrTopY - (r + QUIET_MODULES + 1) * modulePt;
      rects.push({ x, y, size: modulePt, finder: isFinderModule(r, c, m.size) });
    }
  }
  return rects;
}

const PT_PER_INCH = 72;
const LABEL_BAND_PT = 36;
const CROP_LEN = 12;

// ---- minimal hand-rolled PDF writer ----------------------------------------
// We emit a single-page PDF whose content stream is a sequence of vector
// operators (filled rects for QR modules + background, stroked lines for crop
// marks, and a text run in Helvetica-Bold). This replaces pdf-lib, which was by
// far the heaviest bundle dependency, while producing byte-identical-in-spirit
// output (same geometry/colors/label) and a valid PDF the tests/callers accept.

type RGB01 = readonly [number, number, number];
type PdfImage = { width: number; height: number; rgb: Uint8Array };
const rgb = (r: number, g: number, b: number): RGB01 => [r, g, b];
const rgb01 = ([r, g, b]: RGB): RGB01 => [r / 255, g / 255, b / 255];

function flattenLogo(logo: RgbaImage, light: RGB): PdfImage {
  const out = new Uint8Array(logo.width * logo.height * 3);
  for (let y = 0; y < logo.height; y++) {
    for (let x = 0; x < logo.width; x++) {
      const i = (y * logo.width + x) * 4;
      const j = (y * logo.width + x) * 3;
      const alpha = logo.data[i + 3] / 255;
      out[j] = Math.round(logo.data[i] * alpha + light[0] * (1 - alpha));
      out[j + 1] = Math.round(logo.data[i + 1] * alpha + light[1] * (1 - alpha));
      out[j + 2] = Math.round(logo.data[i + 2] * alpha + light[2] * (1 - alpha));
    }
  }
  return { width: logo.width, height: logo.height, rgb: out };
}

async function flate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes.slice().buffer]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// PDF reals: trim to a compact representation, avoid scientific notation.
function num(n: number): string {
  if (!Number.isFinite(n)) n = 0;
  if (Number.isInteger(n)) return String(n);
  let s = n.toFixed(4);
  s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

function col(c: RGB01): string {
  return `${num(c[0])} ${num(c[1])} ${num(c[2])}`;
}

// PDF has no circle/rounded-rect primitive; approximate with cubic Béziers.
const KAPPA = 0.5522847498;

// A filled circle at the shared DOT_RADIUS (0.52*module — the decode-gated
// floor+margin every raster/vector path uses; see qr-raster.ts).
function circlePath(x: number, y: number, size: number): string {
  const rad = size * DOT_RADIUS;
  const cx = x + size / 2, cy = y + size / 2;
  const k = rad * KAPPA;
  return [
    `${num(cx + rad)} ${num(cy)} m`,
    `${num(cx + rad)} ${num(cy + k)} ${num(cx + k)} ${num(cy + rad)} ${num(cx)} ${num(cy + rad)} c`,
    `${num(cx - k)} ${num(cy + rad)} ${num(cx - rad)} ${num(cy + k)} ${num(cx - rad)} ${num(cy)} c`,
    `${num(cx - rad)} ${num(cy - k)} ${num(cx - k)} ${num(cy - rad)} ${num(cx)} ${num(cy - rad)} c`,
    `${num(cx + k)} ${num(cy - rad)} ${num(cx + rad)} ${num(cy - k)} ${num(cx + rad)} ${num(cy)} c`,
  ].join("\n");
}

// A rounded square (corner radius 0.3*module) — only the corners are trimmed, so
// ink coverage stays >90%.
function roundRectPath(x: number, y: number, size: number): string {
  const rad = size * 0.3;
  const k = rad * KAPPA;
  const x1 = x + size, y1 = y + size;
  return [
    `${num(x + rad)} ${num(y)} m`,
    `${num(x1 - rad)} ${num(y)} l`,
    `${num(x1 - rad + k)} ${num(y)} ${num(x1)} ${num(y + rad - k)} ${num(x1)} ${num(y + rad)} c`,
    `${num(x1)} ${num(y1 - rad)} l`,
    `${num(x1)} ${num(y1 - rad + k)} ${num(x1 - rad + k)} ${num(y1)} ${num(x1 - rad)} ${num(y1)} c`,
    `${num(x + rad)} ${num(y1)} l`,
    `${num(x + rad - k)} ${num(y1)} ${num(x)} ${num(y1 - rad + k)} ${num(x)} ${num(y1 - rad)} c`,
    `${num(x)} ${num(y + rad)} l`,
    `${num(x)} ${num(y + rad - k)} ${num(x + rad - k)} ${num(y)} ${num(x + rad)} ${num(y)} c`,
  ].join("\n");
}

// Escape a string for a PDF literal string `(...)`. We only ever emit ASCII
// label text ("Scan me" / "^ Scan me"), but escape defensively.
function pdfString(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "(" || ch === ")" || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else out += ch;
  }
  return out;
}

// Widths (per 1000 units of em) for Helvetica-Bold for the ASCII glyphs we use.
// Source: the AFM metrics for the base-14 font Helvetica-Bold. We only need the
// characters that can appear in our labels: space, letters, and '^'.
const HELV_BOLD_WIDTHS: Record<string, number> = {
  " ": 278, "^": 584,
  S: 667, c: 556, a: 556, n: 611, m: 889, e: 556,
};

function textWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) units += HELV_BOLD_WIDTHS[ch] ?? 556;
  return (units / 1000) * fontSize;
}

export async function renderQrPdf(
  url: string,
  opts: {
    sizeInches: PrintSizeIn | number;
    label: ScanLabel;
    style?: QrStyle;
    logo?: { image: RgbaImage; areaFraction: number };
  }
): Promise<Uint8Array> {
  const m = qrMatrix(url);
  const totalModules = m.size + QUIET_MODULES * 2;
  const qrSidePt = opts.sizeInches * PT_PER_INCH;
  const pagePt = qrSidePt + LABEL_BAND_PT;
  const modulePt = qrSidePt / totalModules;
  const qrTopY = pagePt;

  // Build the page content stream.
  const parts: string[] = [];

  // Filled rectangle helper: `x y w h re f`.
  const fillRect = (x: number, y: number, w: number, h: number, c: RGB01) => {
    parts.push(`${col(c)} rg`);
    parts.push(`${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);
  };

  if (opts.style) {
    fillRect(0, 0, qrSidePt, pagePt, rgb01(opts.style.light));
  }

  const dark = opts.style?.dark;
  const gradTo = opts.style?.gradientBottom;
  const shape = opts.style?.moduleShape ?? "square";
  const qrTopEdge = qrTopY - QUIET_MODULES * modulePt;
  const qrSpan = m.size * modulePt;
  for (const rect of qrModuleRects(m, modulePt, qrTopY)) {
    let color: RGB01 = rgb(0, 0, 0);
    if (dark && gradTo) {
      const t = Math.min(1, Math.max(0, (qrTopEdge - (rect.y + rect.size)) / qrSpan));
      color = rgb(
        (dark[0] + (gradTo[0] - dark[0]) * t) / 255,
        (dark[1] + (gradTo[1] - dark[1]) * t) / 255,
        (dark[2] + (gradTo[2] - dark[2]) * t) / 255
      );
    } else if (dark) {
      color = rgb01(dark);
    }
    // Finders always solid squares; data modules follow the style shape.
    const asShape = rect.finder ? "square" : shape;
    if (asShape === "dots") {
      parts.push(`${col(color)} rg`);
      parts.push(circlePath(rect.x, rect.y, rect.size));
      parts.push("f");
    } else if (asShape === "rounded") {
      parts.push(`${col(color)} rg`);
      parts.push(roundRectPath(rect.x, rect.y, rect.size));
      parts.push("f");
    } else {
      fillRect(rect.x, rect.y, rect.size, rect.size, color);
    }
  }

  let pdfLogo: PdfImage | undefined;
  if (opts.logo) {
    const light = opts.style?.light ?? [255, 255, 255];
    const { window } = planLogoBox(m, opts.style?.ecLevel ?? "H", opts.logo.areaFraction);
    const windowX = (window.col0 + QUIET_MODULES) * modulePt;
    const windowY = qrTopY - (window.row1 + QUIET_MODULES + 1) * modulePt;
    const windowSide = window.side * modulePt;
    fillRect(windowX, windowY, windowSide, windowSide, rgb01(light));

    const interiorX = windowX + modulePt;
    const interiorY = windowY + modulePt;
    const interiorSide = windowSide - modulePt * 2;
    const scale = Math.min(interiorSide / opts.logo.image.width, interiorSide / opts.logo.image.height);
    const logoWidth = opts.logo.image.width * scale;
    const logoHeight = opts.logo.image.height * scale;
    const logoX = interiorX + (interiorSide - logoWidth) / 2;
    const logoY = interiorY + (interiorSide - logoHeight) / 2;
    parts.push("q");
    parts.push(`${num(logoWidth)} 0 0 ${num(logoHeight)} ${num(logoX)} ${num(logoY)} cm`);
    parts.push("/Im1 Do");
    parts.push("Q");
    const flattened = flattenLogo(opts.logo.image, light);
    pdfLogo = { ...flattened, rgb: await flate(flattened.rgb) };
  }

  // Crop marks: stroked black lines, 0.5pt.
  parts.push("0 0 0 RG");
  parts.push("0.5 w");
  const mark = (x1: number, y1: number, x2: number, y2: number) =>
    parts.push(`${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  mark(0, pagePt, CROP_LEN, pagePt); mark(0, pagePt, 0, pagePt - CROP_LEN);
  mark(qrSidePt, pagePt, qrSidePt - CROP_LEN, pagePt); mark(qrSidePt, pagePt, qrSidePt, pagePt - CROP_LEN);
  mark(0, 0, CROP_LEN, 0); mark(0, 0, 0, CROP_LEN);
  mark(qrSidePt, 0, qrSidePt - CROP_LEN, 0); mark(qrSidePt, 0, qrSidePt, CROP_LEN);

  // Label. "arrow" uses "^ Scan me" (ASCII caret) — WinAnsi/base-14 safe;
  // the original avoided U+2191 for the same reason.
  const text = opts.label === "arrow" ? "^ Scan me" : "Scan me";
  const fontSize = 12;
  const tw = textWidth(text, fontSize);
  const tx = (qrSidePt - tw) / 2;
  const ty = (LABEL_BAND_PT - fontSize) / 2;

  if (opts.label === "framed") {
    // White fill + black 1pt border around the label.
    const bx = tx - 6, by = ty - 4, bw = tw + 12, bh = fontSize + 8;
    fillRect(bx, by, bw, bh, rgb(1, 1, 1));
    parts.push("0 0 0 RG");
    parts.push("1 w");
    parts.push(`${num(bx)} ${num(by)} ${num(bw)} ${num(bh)} re S`);
  }

  // Draw text: black fill, Helvetica-Bold (resource /F1).
  parts.push("0 0 0 rg");
  parts.push("BT");
  parts.push(`/F1 ${num(fontSize)} Tf`);
  parts.push(`${num(tx)} ${num(ty)} Td`);
  parts.push(`(${pdfString(text)}) Tj`);
  parts.push("ET");

  const content = parts.join("\n") + "\n";

  return Promise.resolve(buildPdf(qrSidePt, pagePt, content, pdfLogo));
}

// Assemble the objects, the xref table, and the trailer into final PDF bytes.
function buildPdf(widthPt: number, heightPt: number, content: string, image?: PdfImage): Uint8Array {
  const enc = new TextEncoder();
  const contentBytes = enc.encode(content);

  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Page, 4: Contents (stream), 5: Font.
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
  objects[3] =
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(widthPt)} ${num(heightPt)}] ` +
    `/Resources << /Font << /F1 5 0 R >>${image ? " /XObject << /Im1 6 0 R >>" : ""} >> /Contents 4 0 R >>`;
  // Object 4 (the content stream) is assembled with binary length below.
  objects[5] =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";

  const header = "%PDF-1.4\n%âãÏÓ\n";
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const xref: number[] = [];

  const push = (bytes: Uint8Array) => {
    chunks.push(bytes);
    offset += bytes.length;
  };

  push(enc.encode(header));

  const writeObj = (n: number, body: string) => {
    xref[n] = offset;
    push(enc.encode(`${n} 0 obj\n${body}\nendobj\n`));
  };

  const writeStreamObj = (n: number, dict: string, streamBytes: Uint8Array) => {
    xref[n] = offset;
    push(enc.encode(`${n} 0 obj\n${dict}\nstream\n`));
    push(streamBytes);
    push(enc.encode("\nendstream\nendobj\n"));
  };

  writeObj(1, objects[1]);
  writeObj(2, objects[2]);
  writeObj(3, objects[3]);
  writeStreamObj(4, `<< /Length ${contentBytes.length} >>`, contentBytes);
  writeObj(5, objects[5]);
  if (image) {
    writeStreamObj(
      6,
      `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.rgb.length} >>`,
      image.rgb,
    );
  }

  const count = image ? 7 : 6;
  const xrefOffset = offset;
  let xrefStr = `xref\n0 ${count}\n`;
  xrefStr += "0000000000 65535 f \n";
  for (let i = 1; i < count; i++) {
    const off = xref[i] ?? 0;
    xrefStr += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  push(enc.encode(xrefStr));

  const trailer =
    `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  push(enc.encode(trailer));

  // Concatenate.
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

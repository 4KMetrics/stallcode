import { describe, it, expect } from "vitest";
import { renderQrPng } from "./qr-png";
import { getStyle } from "./styles";

describe("renderQrPng", () => {
  it("returns PNG bytes (magic header)", async () => {
    const bytes = await renderQrPng("https://stallco.de/jordan", 2);
    expect(bytes[0]).toBe(0x89); expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x4e); expect(bytes[3]).toBe(0x47);
  });
  it("a larger print size yields a larger byte payload", async () => {
    const small = await renderQrPng("https://stallco.de/jordan", 2);
    const large = await renderQrPng("https://stallco.de/jordan", 6);
    expect(large.length).toBeGreaterThan(small.length);
  });
});

describe("renderQrPng with a style", () => {
  it("produces a valid PNG for a styled QR", async () => {
    const bytes = await renderQrPng("https://stallco.de/jordan", 2, getStyle("midnight"));
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);
  });
});

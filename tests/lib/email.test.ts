import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { encode as encodePng } from "fast-png";

// Mock the Resend SDK itself (not our module) so sendOneShotEmail's real look-
// resolution/decode-gate/telemetry logic runs for real, with no network call.
// Mirrors tests/lib/oneshot-checkout-params.test.ts's approach for the Stripe SDK.
const send = vi.fn().mockResolvedValue({});
vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));
vi.mock("../../src/lib/telemetry", () => ({ emit: vi.fn() }));

import { sendOneShotEmail } from "../../src/lib/email";
import { emit } from "../../src/lib/telemetry";
import * as qrPng from "../../src/lib/qr-png";
import * as qrPdf from "../../src/lib/qr-pdf";
import * as printQa from "../../src/lib/print-qa";
import { ONESHOT_LOGO_PREFIX } from "../../src/lib/qr-logo";

beforeEach(() => {
  send.mockClear();
  vi.mocked(emit).mockClear();
  vi.restoreAllMocks();
});

// LOOK PERSISTENCE (Task 3 fix, founder-directed): the delivery email must render
// the buyer's STORED look — precedence custom pair > style_id > plain — exactly
// like the paid download and the booth render path, with the same delivery-time
// decode-gate net.
describe("sendOneShotEmail — renders the buyer's stored look", () => {
  it("a pair-bearing purchase renders the CUSTOM colors in both the attachments and the inline preview (colors beat style_id)", async () => {
    const pngSpy = vi.spyOn(qrPng, "renderQrPng");
    const pdfSpy = vi.spyOn(qrPdf, "renderQrPdf");
    await sendOneShotEmail(
      env as any, "buyer@x.co", "https://acme.example/colors",
      "https://stallco.de/oneshot/done?session_id=cs_colors",
      "midnight", // present but must lose to the pair below (defense-in-depth precedence)
      { dark: "#1a2b4a", light: "#faf6ed" }
    );
    expect(pngSpy.mock.lastCall?.[2]).toMatchObject({ id: "custom", dark: [26, 43, 74], light: [250, 246, 237] });
    expect(pdfSpy.mock.lastCall?.[1]).toMatchObject({ style: { id: "custom" } });
    expect(send).toHaveBeenCalledOnce();
    const html = send.mock.calls[0][0].html as string;
    expect(html).toContain("dark=%231a2b4a");
    expect(html).toContain("light=%23faf6ed");
  });

  it("a plain purchase (no colors, no style_id) renders plain — style arg undefined", async () => {
    const pngSpy = vi.spyOn(qrPng, "renderQrPng");
    await sendOneShotEmail(
      env as any, "buyer@x.co", "https://acme.example/plain",
      "https://stallco.de/oneshot/done?session_id=cs_plain"
    );
    expect(pngSpy.mock.lastCall?.[2]).toBeUndefined();
    const html = send.mock.calls[0][0].html as string;
    expect(html).not.toContain("&dark=");
    expect(html).not.toContain("&style=");
  });

  it("a curated style_id with no colors still renders that style (unaffected)", async () => {
    const pngSpy = vi.spyOn(qrPng, "renderQrPng");
    await sendOneShotEmail(
      env as any, "buyer@x.co", "https://acme.example/styleid",
      "https://stallco.de/oneshot/done?session_id=cs_styleid",
      "midnight"
    );
    expect(pngSpy.mock.lastCall?.[2]).toMatchObject({ id: "midnight" });
  });

  it("renders the stored logo in both one-shot email attachments", async () => {
    const data = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 200;
      data[i + 1] = 30;
      data[i + 2] = 60;
      data[i + 3] = 255;
    }
    const key = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
    await env.QR_ASSETS.put(key, encodePng({ width: 16, height: 16, data, channels: 4 }));

    await sendOneShotEmail(
      env as any,
      "buyer@x.co",
      "https://acme.example/email-logo",
      "https://stallco.de/oneshot/done?session_id=cs_logo",
      undefined,
      undefined,
      key,
    );

    const message = send.mock.calls[0][0];
    const png = message.attachments.find((item: any) => item.contentType === "image/png");
    const pdf = message.attachments.find((item: any) => item.contentType === "application/pdf");
    expect(png).toBeDefined();
    expect(pdf).toBeDefined();
    const pdfText = new TextDecoder("latin1").decode(
      Uint8Array.from(atob(pdf.content), (char) => char.charCodeAt(0)),
    );
    expect(pdfText).toContain("/Subtype /Image");
    expect(pdfText).toContain("/Im1 Do");
  });

  it("never replaces a missing stored logo with plain email attachments", async () => {
    const missingKey = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;

    await sendOneShotEmail(
      env as any,
      "buyer@x.co",
      "https://acme.example/missing-email-logo",
      "https://stallco.de/oneshot/done?session_id=cs_missing_logo",
      undefined,
      undefined,
      missingKey,
    );

    const message = send.mock.calls[0][0];
    expect(message.attachments).toBeUndefined();
    expect(message.html).not.toContain("<img");
    expect(emit).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ event_type: "email", outcome: "qr_logo_delivery_failed", kind: "one_shot" }),
    );
  });

  // Founder invariant net: fulfillment re-verifies at delivery. Should be unreachable
  // (checkout + the webhook's own copy already gate this pair) — an email can't 422,
  // so failure skips the attachment entirely (never a silent plain downgrade) and
  // leaves a telemetry trace, without crashing the send.
  it("skips the PNG/PDF attachment and emits telemetry when the stored look fails the decode gate — never crashes the send", async () => {
    vi.spyOn(printQa, "decodeMatchesStyle").mockReturnValue(false);
    const pngSpy = vi.spyOn(qrPng, "renderQrPng");
    const pdfSpy = vi.spyOn(qrPdf, "renderQrPdf");
    await expect(
      sendOneShotEmail(
        env as any, "buyer@x.co", "https://acme.example/decodefail",
        "https://stallco.de/oneshot/done?session_id=cs_decodefail",
        undefined, { dark: "#1a2b4a", light: "#faf6ed" }
      )
    ).resolves.toBeUndefined();

    expect(pngSpy).not.toHaveBeenCalled();
    expect(pdfSpy).not.toHaveBeenCalled();
    const call = send.mock.calls[0][0];
    expect(call.attachments).toBeUndefined();
    expect(call.html).not.toContain("&dark="); // inline preview also falls back to plain
    expect(emit).toHaveBeenCalledWith(
      expect.anything(), undefined,
      expect.objectContaining({ event_type: "email", outcome: "qr_decode_failed", kind: "one_shot" })
    );
  });
});

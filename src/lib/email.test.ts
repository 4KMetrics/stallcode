import { describe, it, expect, vi, beforeEach } from "vitest";
import { decode, encode as encodePng } from "fast-png";
import { ONESHOT_LOGO_PREFIX } from "./qr-logo";

type SendResult = {
  data: { id: string } | null;
  error: { name: string; message: string } | null;
};
const sendMock = vi.fn(async (): Promise<SendResult> => ({
  data: { id: "email_1" },
  error: null,
}));
vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return { emails: { send: sendMock } };
  }),
}));
vi.mock("./telemetry", () => ({ emit: vi.fn() }));

import * as qrPng from "./qr-png";
import { sendClaimEmail, sendOtpEmail, sendRenewalEmail } from "./email";
import { emit } from "./telemetry";

const claimEnv = {
  RESEND_API_KEY: "re_test",
  EMAIL_FROM: "StallCode <hello@stallco.de>",
  PUBLIC_SITE_URL: "https://stallco.de",
} as any;

describe("sendOtpEmail", () => {
  it("rejects when Resend resolves with its normal error result", async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "application_error", message: "provider unavailable" },
    });

    await expect(sendOtpEmail(claimEnv, "jordan@example.com", "123456"))
      .rejects.toThrow("resend: application_error: provider unavailable");
  });
});

describe("sendClaimEmail", () => {
  beforeEach(() => {
    sendMock.mockClear();
    vi.mocked(emit).mockClear();
  });

  it("frames the claim link as a backup, with slug host + claim URL in html and a plain-text part", async () => {
    await sendClaimEmail(
      { RESEND_API_KEY: "re_test", EMAIL_FROM: "StallCode <hello@stallco.de>", PUBLIC_SITE_URL: "https://stallco.de" } as any,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=abc"
    );
    expect(sendMock).toHaveBeenCalledOnce();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const arg = (sendMock.mock.calls as any)[0][0] as { from: string; to: string; subject: string; html: string; text: string };
    expect(arg.from).toBe("StallCode <hello@stallco.de>");
    expect(arg.to).toBe("jordan@example.com");

    // Backup framing in the subject.
    expect(arg.subject.toLowerCase()).toContain("backup");

    // Still includes the slug host + claim URL.
    expect(arg.html).toContain("stallco.de/jordan");
    expect(arg.html).toContain("https://stallco.de/api/claim?token=abc");

    // Reads as a backup, not the primary CTA: already signed in on the pay device,
    // only needed to get back in from another device.
    expect(arg.html.toLowerCase()).toContain("already signed in");
    expect(arg.html.toLowerCase()).toContain("another device");

    // Plain-text part for deliverability, with the claim URL too.
    expect(typeof arg.text).toBe("string");
    expect(arg.text).toContain("https://stallco.de/api/claim?token=abc");
    expect(arg.text.toLowerCase()).toContain("already signed in");
  });

  it("carries the vendor's QR: inline img + PNG/PDF print attachments", async () => {
    await sendClaimEmail(claimEnv, "jordan@example.com", "jordan", "https://stallco.de/api/claim?token=abc");
    const arg = (sendMock.mock.calls as any).at(-1)[0];

    // Inline: remote img at the hosted QR endpoint + a print caption.
    expect(arg.html).toContain('src="https://stallco.de/api/qr?slug=jordan&format=png&size=4"');
    expect(arg.html.toLowerCase()).toContain("print this code");
    expect(arg.html).toContain("scans to stallco.de/jordan");

    // Attachments: both formats, exact filenames, non-empty base64 content.
    expect(Array.isArray(arg.attachments)).toBe(true);
    expect(arg.attachments).toHaveLength(2);
    expect(arg.attachments.map((a: any) => a.filename)).toEqual([
      "stallcode-qr-jordan-4in.png",
      "stallcode-qr-jordan-4in.pdf",
    ]);
    for (const a of arg.attachments) {
      expect(typeof a.content).toBe("string");
      expect(a.content.length).toBeGreaterThan(0);
    }

    // Plain-text part mentions the attachments.
    expect(arg.text.toLowerCase()).toContain("attached");
  });

  it("renders the saved custom colors in the claim-email PNG attachment", async () => {
    await sendClaimEmail(
      claimEnv,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=abc",
      true,
      { qrStyle: null, qrDark: "#1a2b4a", qrLight: "#faf6ed", qrLogoKey: null },
    );

    const message = (sendMock.mock.calls as any).at(-1)[0];
    const attachment = message.attachments.find((item: any) => item.contentType === "image/png");
    const bytes = Uint8Array.from(atob(attachment.content), (char) => char.charCodeAt(0));
    const image = decode(bytes);
    const colors = new Set<string>();
    for (let i = 0; i < image.data.length; i += image.channels) {
      colors.add(`${image.data[i]},${image.data[i + 1]},${image.data[i + 2]}`);
    }

    expect(colors).toContain("26,43,74");
    expect(colors).toContain("250,246,237");
  });

  it("renders the saved custom colors in the claim-email PDF attachment", async () => {
    await sendClaimEmail(
      claimEnv,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=abc",
      true,
      { qrStyle: null, qrDark: "#1a2b4a", qrLight: "#faf6ed", qrLogoKey: null },
    );

    const message = (sendMock.mock.calls as any).at(-1)[0];
    const attachment = message.attachments.find((item: any) => item.contentType === "application/pdf");
    const bytes = Uint8Array.from(atob(attachment.content), (char) => char.charCodeAt(0));
    const pdf = new TextDecoder("latin1").decode(bytes);

    expect(pdf).toContain("0.102 0.1686 0.2902 rg");
    expect(pdf).toContain("0.9804 0.9647 0.9294 rg");
  });

  it("renders the saved curated style in the claim-email PNG attachment", async () => {
    await sendClaimEmail(
      claimEnv,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=abc",
      true,
      { qrStyle: "ocean", qrDark: null, qrLight: null, qrLogoKey: null },
    );

    const message = (sendMock.mock.calls as any).at(-1)[0];
    const attachment = message.attachments?.find((item: any) => item.contentType === "image/png");
    expect(attachment).toBeDefined();
    const bytes = Uint8Array.from(atob(attachment.content), (char) => char.charCodeAt(0));
    const image = decode(bytes);
    const colors = new Set<string>();
    for (let i = 0; i < image.data.length; i += image.channels) {
      colors.add(`${image.data[i]},${image.data[i + 1]},${image.data[i + 2]}`);
    }

    expect(colors).toContain("12,52,92");
    expect(colors).toContain("240,248,252");
  });

  it("renders the saved vendor logo in both claim-email attachments", async () => {
    const logoData = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < logoData.length; i += 4) {
      logoData[i] = 200;
      logoData[i + 1] = 30;
      logoData[i + 2] = 60;
      logoData[i + 3] = 255;
    }
    const logoBytes = encodePng({ width: 16, height: 16, data: logoData, channels: 4 });
    const logoKey = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
    const env = {
      ...claimEnv,
      QR_ASSETS: {
        get: vi.fn(async (key: string) => key === logoKey
          ? { arrayBuffer: async () => logoBytes.buffer.slice(logoBytes.byteOffset, logoBytes.byteOffset + logoBytes.byteLength) }
          : null),
      },
    } as any;

    await sendClaimEmail(
      env,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=abc",
      true,
      { qrStyle: null, qrDark: null, qrLight: null, qrLogoKey: logoKey },
    );

    const message = (sendMock.mock.calls as any).at(-1)[0];
    const pngAttachment = message.attachments?.find((item: any) => item.contentType === "image/png");
    const pdfAttachment = message.attachments?.find((item: any) => item.contentType === "application/pdf");
    expect(pngAttachment).toBeDefined();
    expect(pdfAttachment).toBeDefined();

    const png = decode(Uint8Array.from(atob(pngAttachment.content), (char) => char.charCodeAt(0)));
    const colors = new Set<string>();
    for (let i = 0; i < png.data.length; i += png.channels) {
      colors.add(`${png.data[i]},${png.data[i + 1]},${png.data[i + 2]}`);
    }
    expect(colors).toContain("200,30,60");

    const pdf = new TextDecoder("latin1").decode(
      Uint8Array.from(atob(pdfAttachment.content), (char) => char.charCodeAt(0)),
    );
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Im1 Do");
  });

  it("sends the claim link without a broken QR when the saved logo is missing", async () => {
    const logoKey = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
    const env = {
      ...claimEnv,
      QR_ASSETS: { get: vi.fn(async () => null) },
    } as any;

    await sendClaimEmail(
      env,
      "jordan@example.com",
      "jordan",
      "https://stallco.de/api/claim?token=secret",
      true,
      { qrStyle: null, qrDark: null, qrLight: null, qrLogoKey: logoKey },
    );

    const message = (sendMock.mock.calls as any).at(-1)[0];
    expect(message.attachments).toBeUndefined();
    expect(message.html).not.toContain("<img");
    expect(message.html).not.toContain("Print this code");
    expect(message.html).toContain("https://stallco.de/api/claim?token=secret");
    const event = vi.mocked(emit).mock.lastCall?.[2];
    expect(event).toMatchObject({ event_type: "email", outcome: "qr_attach_failed", kind: "claim" });
    expect(JSON.stringify(event)).not.toContain("jordan@example.com");
    expect(JSON.stringify(event)).not.toContain("token=secret");
  });

  it("pre-existing account (accountCreated=false): 'sign in here to claim' copy, NOT the false 'already signed in'", async () => {
    await sendClaimEmail(claimEnv, "jordan@example.com", "jordan", "https://stallco.de/api/claim?token=abc", false);
    const arg = (sendMock.mock.calls as any).at(-1)[0];

    // These buyers landed on claimed=pending and are NOT signed in — the "no action
    // needed / already signed in" line would be a lie.
    expect(arg.html.toLowerCase()).not.toContain("already signed in");
    expect(arg.text.toLowerCase()).not.toContain("already signed in");
    // The claim link is the primary sign-in action.
    expect(arg.html.toLowerCase()).toContain("sign in here to claim");
    expect(arg.text.toLowerCase()).toContain("sign in here to claim");
    expect(arg.html).toContain("https://stallco.de/api/claim?token=abc");
  });

  it("still sends (without attachments) when QR generation fails", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng").mockRejectedValue(new Error("boom"));
    await sendClaimEmail(claimEnv, "jordan@example.com", "jordan", "https://stallco.de/api/claim?token=abc");
    spy.mockRestore();

    expect(sendMock).toHaveBeenCalledOnce();
    const arg = (sendMock.mock.calls as any)[0][0];
    expect(arg.attachments).toBeUndefined();
    // Core email still intact.
    expect(arg.html).toContain("https://stallco.de/api/claim?token=abc");
    expect(arg.text.toLowerCase()).not.toContain("attached");
  });
});

describe("sendRenewalEmail", () => {
  it("sends a renewal email with the stage message + renew link", async () => {
    await sendRenewalEmail({ RESEND_API_KEY: "re_test", EMAIL_FROM: "StallCode <hello@stallco.de>", PUBLIC_SITE_URL: "https://stallco.de" } as any, "j@x.co", "jordan", "renews in 5 days", "https://stallco.de/app");
    const arg = (sendMock.mock.calls as any).at(-1)[0];
    expect(arg.from).toBe("StallCode <hello@stallco.de>");
    expect(arg.to).toBe("j@x.co");
    expect(arg.html).toContain("renews in 5 days");
    expect(arg.html).toContain("https://stallco.de/app");
  });
});

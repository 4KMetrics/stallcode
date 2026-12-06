import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { encode as encodePng } from "fast-png";
import { POST } from "../../src/pages/api/oneshot/logo";
import { ONESHOT_LOGO_PREFIX, MAX_LOGO_BYTES } from "../../src/lib/qr-logo";

function validPng(w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 30; data[i + 2] = 60; data[i + 3] = 255; }
  return encodePng({ width: w, height: h, data, channels: 4 });
}

function ctx(body: Uint8Array | null, ip = "198.51.100.9", contentLength?: number) {
  const headers: Record<string, string> = { "content-type": "image/png", "CF-Connecting-IP": ip };
  if (contentLength !== undefined) headers["content-length"] = String(contentLength);
  const request = new Request("https://stallco.de/api/oneshot/logo", {
    method: "POST", headers, body: body as unknown as BodyInit,
  });
  return { request } as any;
}

// "My logo" upload (plan-feat-look-step.md Task 4): public + ipLimited, PNG-only,
// server-side re-validated regardless of what the client's canvas transcode claims.
describe("POST /api/oneshot/logo", () => {
  beforeEach(async () => {
    const list = await env.QR_ASSETS.list({ prefix: ONESHOT_LOGO_PREFIX });
    if (list.objects.length) await env.QR_ASSETS.delete(list.objects.map((o) => o.key));
  });

  it("200s a valid PNG upload, stores it under oneshot-pending/, returns {key}", async () => {
    const res = await POST(ctx(validPng()));
    expect(res.status).toBe(200);
    const body = await res.json() as { key: string; width: number; height: number };
    expect(body.key.startsWith(ONESHOT_LOGO_PREFIX)).toBe(true);
    expect(body.key.endsWith(".png")).toBe(true);
    expect(body.width).toBe(16);
    const stored = await env.QR_ASSETS.get(body.key);
    expect(stored).not.toBeNull();
  });

  it("400s a hostile non-PNG upload (spoofed content-type) and stores nothing", async () => {
    const jpegish = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
    const res = await POST(ctx(jpegish));
    expect(res.status).toBe(400);
    const list = await env.QR_ASSETS.list({ prefix: ONESHOT_LOGO_PREFIX });
    expect(list.objects.length).toBe(0);
  });

  it("413s a declared content-length over the 512KB cap without reading the body", async () => {
    const res = await POST(ctx(validPng(), "198.51.100.10", MAX_LOGO_BYTES + 1));
    expect(res.status).toBe(413);
  });

  // Security review (Task 4 follow-up): Content-Length is advisory — a client can
  // omit it or lie, so it can't be the actual bound. A streamed body with NO
  // content-length that exceeds the cap must still be refused, and refused WITHOUT
  // fully buffering it (the point of streaming the check instead of awaiting
  // arrayBuffer() first).
  it("400s a body with no content-length that streams past 512KB — never buffers the rest, stores nothing", async () => {
    const chunkSize = 64 * 1024;
    const chunksToExceedCap = Math.ceil(MAX_LOGO_BYTES / chunkSize) + 2;
    let sent = 0;
    let pulledAfterCap = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= chunksToExceedCap) { controller.close(); return; }
        sent++;
        if (sent * chunkSize > MAX_LOGO_BYTES) pulledAfterCap++;
        controller.enqueue(new Uint8Array(chunkSize));
      },
    });
    const request = new Request("https://stallco.de/api/oneshot/logo", {
      method: "POST",
      headers: { "content-type": "image/png", "CF-Connecting-IP": "198.51.100.21" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: string });

    const res = await POST({ request } as any);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/too large/i);
    // The reader was cancelled at (or just past) the cap — the generator never got
    // asked to produce every one of the oversized chunks.
    expect(sent).toBeLessThan(chunksToExceedCap);

    const list = await env.QR_ASSETS.list({ prefix: ONESHOT_LOGO_PREFIX });
    expect(list.objects.length).toBe(0);
  });

  it("rejects an oversized-dimension PNG (server-side cap, independent of client claims)", async () => {
    // 1200x1200 exceeds MAX_LOGO_DIM (1024) declared in the IHDR itself.
    const big = validPng(1200, 1200);
    const res = await POST(ctx(big));
    expect(res.status).toBe(400);
  });

  it("rate-limits one IP to 10/hour then 429s the 11th", async () => {
    const ip = "203.0.113.95";
    for (let i = 0; i < 10; i++) {
      expect((await POST(ctx(validPng(), ip))).status).toBe(200);
    }
    expect((await POST(ctx(validPng(), ip))).status).toBe(429);
  });

  it("two uploads from the same bytes get two distinct keys (never collide/overwrite)", async () => {
    const a = await (await POST(ctx(validPng(), "203.0.113.96"))).json() as { key: string };
    const b = await (await POST(ctx(validPng(), "203.0.113.96"))).json() as { key: string };
    expect(a.key).not.toBe(b.key);
  });
});

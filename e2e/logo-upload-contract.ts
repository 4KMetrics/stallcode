import { expect, type Page } from "@playwright/test";
import { decode as decodePng, encode as encodePng } from "fast-png";

export const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function expectBoundedPngUploads({
  page,
  prepare,
  input,
  badge,
}: {
  page: Page;
  prepare: () => Promise<void>;
  input: string;
  badge: string;
}) {
  await page.addInitScript(() => {
    const uploads: number[][] = [];
    const nativeFetch = window.fetch.bind(window);
    (window as any).__logoUploadPngs = uploads;
    window.fetch = async (request, init) => {
      if (String(request).includes("/api/oneshot/logo") && init?.body instanceof Blob) {
        uploads.push([...new Uint8Array(await init.body.arrayBuffer())]);
      }
      return nativeFetch(request, init);
    };
  });
  let uploadCount = 0;
  await page.route("**/api/oneshot/logo", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ key: `e2e-logo-key-${++uploadCount}` }),
  }));
  for (const pattern of ["**/api/oneshot/qr*", "**/api/qr*"]) {
    await page.route(pattern, (route) => {
      const url = new URL(route.request().url());
      return url.pathname.endsWith("/qr") && url.searchParams.has("logo_key")
        ? route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG })
        : route.continue();
    });
  }

  await prepare();
  const jpeg = Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 1;
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((value) => resolve(value!), "image/jpeg"),
    );
    return [...new Uint8Array(await blob.arrayBuffer())];
  }));
  const oversized = Buffer.from(encodePng({
    width: 1200,
    height: 2,
    channels: 4,
    data: new Uint8Array(1200 * 2 * 4).fill(255),
  }));
  const files = [
    { name: "logo.jpg", mimeType: "image/jpeg", buffer: jpeg },
    { name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="navy"/></svg>') },
    { name: "logo.png", mimeType: "image/png", buffer: oversized },
  ];

  for (const [index, file] of files.entries()) {
    await page.locator(input).setInputFiles(file);
    await expect.poll(() => page.evaluate(() => (window as any).__logoUploadPngs.length))
      .toBe(index + 1);
    await expect(page.locator(badge)).toContainText(/verified scannable/i);

    const body = Buffer.from(await page.evaluate((uploadIndex) =>
      (window as any).__logoUploadPngs[uploadIndex], index));
    expect(body.subarray(0, PNG_SIGNATURE.length), `${file.name} starts with a PNG signature`)
      .toEqual(PNG_SIGNATURE);
    const decoded = decodePng(body);
    expect(Math.max(decoded.width, decoded.height), `${file.name} is bounded`)
      .toBeLessThanOrEqual(1024);
  }
}

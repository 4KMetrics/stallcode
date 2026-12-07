import { expect, test } from "@playwright/test";
import { STYLES } from "../src/lib/styles";
import { recordBlobUrls } from "./blob-url-recorder";
import { contrastRatio } from "./color-contrast";
import { expectBoundedPngUploads, ONE_PIXEL_PNG } from "./logo-upload-contract";

// Two customer modes only: Ink owns the scan-safe palette; My brand owns
// verified logo upload. Renderer mechanisms are not separate choices.

test("look section stays hidden until the link is valid, then reveals with Ink active", async ({ page }) => {
  await page.goto("/oneshot");

  await expect(page.locator("#look-section")).toBeHidden();
  const placeholderStyle = await page.locator("#qrplaceholder .placeholder-text").evaluate((element) => ({
    color: getComputedStyle(element).color,
    backgroundColor: getComputedStyle(element.closest(".qr-wrapper")!).backgroundColor,
    fontSize: getComputedStyle(element).fontSize,
  }));
  expect(placeholderStyle.fontSize).toBe("13px");
  expect(contrastRatio(placeholderStyle.color, placeholderStyle.backgroundColor)).toBeGreaterThanOrEqual(4.5);

  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#lk-ink")).toHaveClass(/active/);
  await expect(page.locator("#lk-ink")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#looks .lk")).toHaveText(["Ink", "My brand"]);
  await expect(page.locator("#lk-brand")).toBeVisible();
  await expect(page.locator("#colors-panel")).toBeVisible();
  await expect(page.locator("#colors-panel input[type=color]")).toHaveCount(0);
  await expect(page.locator("#presets .preset")).toHaveCount(11);
});

test("one-shot Ink swatches are named 44px targets without 320px overflow", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  const swatches = page.locator("#presets .preset");
  expect(await swatches.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("aria-label"))))
    .toEqual(STYLES.map((style) => `Use ${style.name} ink`));
  expect(await swatches.evaluateAll((buttons) =>
    buttons.every((button) => !button.getAttribute("aria-label")?.includes("#"))))
    .toBe(true);
  expect(await swatches.evaluateAll((buttons) =>
    buttons.every((button) => {
      const box = button.getBoundingClientRect();
      return box.width >= 44 && box.height >= 44;
    })))
    .toBe(true);
  await swatches.first().hover();
  expect(await swatches.first().evaluate((button) => getComputedStyle(button).transform))
    .not.toBe("none");
  const rgbHex = (rgb: readonly number[]) =>
    `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  expect(await swatches.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("title"))))
    .toEqual(STYLES.map((style) => `${rgbHex(style.dark)} on ${rgbHex(style.light)}`));
  expect(await page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    .toBe(true);
  await page.setViewportSize({ width: 1136, height: 844 });
  await expect.poll(async () => (await page.locator(".qr-wrapper").boundingBox())?.width)
    .toBe(262);
});

test("entering a link does not trigger theme harvesting or override Ink", async ({ page }) => {
  let harvests = 0;
  await page.route("**/api/oneshot/theme-suggest*", async (route) => {
    harvests++;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ found: true }) });
  });
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#lk-ink")).toHaveClass(/active/);
  expect(harvests).toBe(0);
});

test("the QR replaces the placeholder and stays inside its paper tile", async ({ page }) => {
  await page.goto("/oneshot");
  await expect(page.locator("#qrplaceholder")).toBeVisible();
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#hero-img")).toHaveAttribute("src", /^blob:/, { timeout: 5000 });

  await expect(page.locator("#qrplaceholder")).toBeHidden();
  const tile = (await page.locator(".qr-wrapper").boundingBox())!;
  const qr = (await page.locator("#hero-img").boundingBox())!;
  expect(qr.x).toBeGreaterThanOrEqual(tile.x);
  expect(qr.x + qr.width).toBeLessThanOrEqual(tile.x + tile.width + 0.5);

  await page.locator("#url").clear();
  await expect(page.locator("#qrplaceholder")).toBeVisible();
});

test("selecting an Ink swatch swaps the hero and keeps Ink active", async ({ page }) => {
  await recordBlobUrls(page);
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#hero-img")).toHaveAttribute("src", /^blob:/, { timeout: 5000 });
  const before = await page.locator("#hero-img").getAttribute("src");

  await page.locator("#presets .preset").nth(1).click();
  await expect(page.locator("#lk-ink")).toHaveClass(/active/);

  await expect(page.locator("#scan-badge")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#scan-badge")).not.toHaveClass(/\bbad\b/);
  await expect(page.locator("#scan-badge")).toContainText(/verified scannable/i);
  await expect(page.locator("#hero-img")).toHaveAttribute("src", /^blob:/);
  // A different look must fetch a different render — the hero src actually changed.
  await expect.poll(() => page.locator("#hero-img").getAttribute("src")).not.toBe(before);
  const after = await page.locator("#hero-img").getAttribute("src");
  const lifecycle = await page.evaluate(() => (window as any).__blobUrlLog);
  expect(lifecycle.revoked).toContain(before);
  expect(lifecycle.revoked).not.toContain(after);
  await expect.poll(() => page.locator("#hero-img").evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBeGreaterThan(0);
  await expect(page.locator("#buy")).toBeEnabled();

  await page.locator("#url").clear();
  await expect(page.locator("#hero-img")).toBeHidden();
  const hiddenLifecycle = await page.evaluate(() => (window as any).__blobUrlLog);
  expect(hiddenLifecycle.revoked).toContain(after);
});

test("clearing the link supersedes an in-flight hidden hero render", async ({ page }) => {
  await recordBlobUrls(page);
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/oneshot/qr*", async (route) => {
    markStarted();
    await gate;
    await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
  });

  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await started;
  const finished = page.waitForResponse((response) =>
    response.url().includes("/api/oneshot/qr") && response.status() === 200);
  await page.locator("#url").clear();
  release();
  await finished;
  await page.waitForTimeout(100);

  const state = await page.locator("#hero-img").evaluate((image: HTMLImageElement) => ({
    src: image.getAttribute("src"),
    blobUrl: image.dataset.blobUrl ?? null,
  }));
  expect(state).toEqual({ src: null, blobUrl: null });
  const lifecycle = await page.evaluate(() => (window as any).__blobUrlLog);
  expect(lifecycle.created).toEqual(lifecycle.revoked);
});

test("a preview throttle stays neutral while a decode refusal still blocks Buy", async ({ page }) => {
  let status: number | null = null;
  await page.route("**/api/oneshot/qr*", (route) => status === null
    ? route.continue()
    : route.fulfill({ status, body: status === 429 ? "too many QR requests — try again soon" : "QR didn't decode cleanly." }));
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#scan-badge")).toContainText(/verified scannable/i, { timeout: 5000 });

  status = 429;
  await page.locator("#presets .preset").nth(1).click();
  await expect(page.locator("#scan-badge")).toContainText("Too many previews right now — wait a moment and try again.");
  await expect(page.locator("#scan-badge")).not.toHaveClass(/\bbad\b/);
  await expect(page.locator("#buy")).toBeEnabled();

  status = 422;
  await page.locator("#presets .preset").nth(2).click();
  await expect(page.locator("#scan-badge")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#scan-badge")).toContainText("QR didn't decode cleanly.");
  await expect(page.locator("#buy")).toBeDisabled();
});

test("Buy carries the selected Ink pair, not a style id", async ({ page }) => {
  let capturedBody: any;
  await page.route("**/api/oneshot/checkout", async (route) => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ checkoutUrl: "https://checkout.stripe.test/e2e" }) });
  });

  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await page.locator("#presets .preset").nth(1).click();
  await expect(page.locator("#buy")).toBeEnabled();

  await page.locator("#buy").click();
  await expect.poll(() => capturedBody).toBeTruthy();
  expect(capturedBody.url).toBe("https://example.com");
  expect(capturedBody.dark).toMatch(/^#[0-9a-f]{6}$/i);
  expect(capturedBody.light).toMatch(/^#[0-9a-f]{6}$/i);
  expect(capturedBody.style).toBeUndefined();
});

test("the hero renders real pixels (CSP blob regression net)", async ({ page }) => {
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  const hero = page.locator("#hero-img");
  await expect(hero).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => hero.evaluate((i) => (i as HTMLImageElement).naturalWidth), { timeout: 10_000 })
    .toBeGreaterThan(0);
});

// "My logo" 3-state flow (scratch/design-cards/qr-logo-state.html): a
// server-rejected upload reverts the hero/pill to whatever was active before
// the attempt — the hero never shows a broken state — with a red status.
test("a logo upload failure reverts the look, keeps the hero intact, and shows a red status", async ({ page }) => {
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "That image didn't decode cleanly." }) })
  );
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#lk-ink")).toHaveClass(/active/);

  await page.locator("#logo-file").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect(page.locator("#scan-badge")).toHaveClass(/\bbad\b/, { timeout: 5000 });
  await expect(page.locator("#scan-badge")).toContainText(/didn't decode cleanly/i);
  // Reverted back to Ink — My brand never selects on a failed attempt.
  await expect(page.locator("#lk-ink")).toHaveClass(/active/);
  await expect(page.locator("#lk-brand")).not.toHaveClass(/active/);
  await expect(page.locator("#hero-img")).not.toHaveClass(/dim/);
  // Ink was already valid before the attempt — Buy isn't blocked by it failing.
  await expect(page.locator("#buy")).toBeEnabled();
});

test("a stale Ink response cannot overwrite an in-progress logo upload", async ({ page }) => {
  let markInkStarted!: () => void;
  const inkStarted = new Promise<void>((resolve) => { markInkStarted = resolve; });
  let releaseInk!: () => void;
  const inkReleased = new Promise<void>((resolve) => { releaseInk = resolve; });
  let markLogoStarted!: () => void;
  const logoStarted = new Promise<void>((resolve) => { markLogoStarted = resolve; });
  let releaseLogo!: () => void;
  const logoReleased = new Promise<void>((resolve) => { releaseLogo = resolve; });

  await page.route("**/api/oneshot/qr*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("logo_key")) {
      await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
      return;
    }
    markInkStarted();
    await inkReleased;
    await route.fulfill({ status: 418, contentType: "text/plain", body: "stale Ink response" });
  });
  await page.route("**/api/oneshot/logo", async (route) => {
    markLogoStarted();
    await logoReleased;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ key: "e2e-logo-key" }) });
  });

  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await inkStarted;
  await page.locator("#logo-file").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });
  await logoStarted;

  const badge = page.locator("#scan-badge");
  await expect(badge).toHaveText("Adding your logo…");
  await expect(badge).toHaveClass(/\bbusy\b/);
  await expect(page.locator("#hero-img")).toHaveClass(/\bdim\b/);

  const staleResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/oneshot/qr" && !url.searchParams.has("logo_key");
  });
  releaseInk();
  await (await staleResponse).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  await expect(badge).toHaveText("Adding your logo…");
  await expect(badge).toHaveClass(/\bbusy\b/);
  await expect(page.locator("#hero-img")).toHaveClass(/\bdim\b/);

  releaseLogo();
  await expect(page.locator("#lk-brand")).toHaveClass(/active/);
  await expect(badge).toContainText(/verified scannable/i);
  await expect(page.locator("#logo-change")).toBeVisible();
  await expect(page.locator("#hero-img")).not.toHaveClass(/\bdim\b/);
});

test("My brand opens upload and becomes active only after verification", async ({ page }) => {
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ key: "e2e-logo-key" }) })
  );
  // Only the logo-composite render is mocked (with a real, tiny PNG) — the point
  // under test is the STATE MACHINE (dim/chip/badge/pill), not the server's
  // actual R2 logo-compositing pipeline (covered by qr-logo-verify tests). Every
  // other /api/oneshot/qr request (the Ink render on URL-valid) hits the real
  // endpoint, same as the CSP regression-net test above.
  await page.route("**/api/oneshot/qr*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("logo_key")) {
      return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
    }
    return route.continue();
  });
  await page.goto("/oneshot");
  await page.locator("#url").fill("https://example.com");
  await expect(page.locator("#look-section")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#hero-img")).toHaveAttribute("src", /^blob:/, { timeout: 5000 });
  const before = await page.locator("#hero-img").getAttribute("src");

  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#lk-brand").click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect(page.locator("#lk-brand")).toHaveClass(/active/);
  await expect(page.locator("#scan-badge")).toContainText(/verified scannable/i, { timeout: 5000 });
  await expect(page.locator("#logo-change")).toBeVisible();
  await expect(page.locator("#hero-img")).not.toHaveClass(/dim/);
  await expect.poll(() => page.locator("#hero-img").getAttribute("src")).not.toBe(before);
});

test("the shared transcoder uploads JPEG, SVG, and oversized PNG as bounded PNGs", async ({ page }) => {
  await expectBoundedPngUploads({
    page,
    prepare: async () => {
      await page.goto("/oneshot");
      await page.locator("#url").fill("https://example.com");
      await expect(page.locator("#look-section")).toBeVisible();
    },
    input: "#logo-file",
    badge: "#scan-badge",
  });
});

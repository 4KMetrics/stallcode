import { expect, test, type Page } from "@playwright/test";
import { STYLES } from "../src/lib/styles";
import { recordBlobUrls } from "./blob-url-recorder";
import { contrastRatio } from "./color-contrast";
import { expectBoundedPngUploads, ONE_PIXEL_PNG } from "./logo-upload-contract";

// "Your look" wizard step (founder correction 2026-07-26): one hero QR and
// exactly two customer modes. Ink owns the scan-safe palette; My brand owns
// verified logo upload. Internal renderer mechanisms are not separate choices.

// Fills step 1 (Who) and advances through Pay/Find (both skippable, no gating)
// to land on the Look step (index 3).
async function reachLookStep(page: Page, website = false) {
  await page.goto("/new");
  const slug = `e2e-look-${Date.now().toString(36)}`;
  await page.locator("#slug").fill(slug);
  await page.locator("#name").fill("Look Step Stall");
  await page.locator("#wiz-next").click(); // -> step-pay
  await expect(page.locator("#step-pay")).toBeVisible();
  await page.locator("#wiz-next").click(); // -> step-find
  await expect(page.locator("#step-find")).toBeVisible();
  if (website) {
    await page.locator('#links-container input[data-k="title"]').fill("Website");
    await page.locator('#links-container input[data-k="url"]').fill("https://example.com");
  }
  await page.locator("#wiz-next").click(); // -> step-look
  await expect(page.locator("#step-look")).toBeVisible();
  return slug;
}

test("the wizard has 5 dots and the look step is reachable with Ink active", async ({ page }) => {
  await reachLookStep(page);
  await expect(page.locator(".wiz-dots .dot")).toHaveCount(5);
  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);
  await expect(page.locator("#look-lk-ink")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#looks .lk")).toHaveText(["Ink", "My brand"]);
  await expect(page.locator("#look-lk-brand")).toBeVisible();
  await expect(page.locator("#look-colors-panel")).toBeVisible();
  await expect(page.locator("#look-colors-panel input[type=color]")).toHaveCount(0);
  await expect(page.locator("#look-presets .preset")).toHaveCount(11);
});

test("wizard Ink swatches are named 44px targets without 320px overflow", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await reachLookStep(page);
  const swatches = page.locator("#look-presets .preset");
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
});

// Review fix: boothUrl() must build the preview payload from the server's own
// PUBLIC_SITE_URL (injected via define:vars), never a hardcoded literal or
// location.origin (the app's own stallco.de origin — not the printed public url).
// This zone's PUBLIC_SITE_URL is stallco.de, so that's what the encoded hero src
// must carry — if that env var ever changes, this assertion (correctly) needs
// updating too, unlike a value baked into the client JS.
test("the look-step hero src carries the encoded PUBLIC_SITE_URL, not a hardcoded origin", async ({ page }) => {
  // The hero src is a blob: URL (fetch -> blob), unlike the old synchronous
  // tile thumbnails whose src was the raw API URL — capture the underlying
  // request instead of reading the (now opaque) img src.
  const requests: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/api/oneshot/qr")) requests.push(r.url()); });
  const slug = await reachLookStep(page);
  await expect(page.locator("#look-hero-img")).toHaveAttribute("src", /^blob:/, { timeout: 5000 });
  expect(requests.some((u) => u.includes("url=" + encodeURIComponent(`https://stallco.de/${slug}`)))).toBe(true);
});

test("a website link does not trigger theme harvesting or override Ink", async ({ page }) => {
  let harvests = 0;
  await page.route("**/api/oneshot/theme-suggest*", async (route) => {
    harvests++;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ found: true, dark: "#1a2e22", light: "#faf6ed", hostname: "example.com" }),
    });
  });
  await reachLookStep(page, true);
  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);
  expect(harvests).toBe(0);
});

test("the wizard shared transcoder uploads bounded PNGs", async ({ page }) => {
  await expectBoundedPngUploads({
    page,
    prepare: async () => { await reachLookStep(page); },
    input: "#look-logo-file",
    badge: "#look-scan-badge",
  });
});

test("selecting an Ink swatch updates the hero while Ink stays active", async ({ page }) => {
  await recordBlobUrls(page);
  await reachLookStep(page);
  await expect(page.locator("#look-hero-img")).toHaveAttribute("src", /^blob:/);
  const before = await page.locator("#look-hero-img").getAttribute("src");

  await page.locator("#look-presets .preset").nth(1).click();
  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);

  await expect(page.locator("#look-scan-badge")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#look-scan-badge")).not.toHaveClass(/\bbad\b/);
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await expect(page.locator("#look-hero-img")).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => page.locator("#look-hero-img").getAttribute("src")).not.toBe(before);
  const after = await page.locator("#look-hero-img").getAttribute("src");
  const lifecycle = await page.evaluate(() => (window as any).__blobUrlLog);
  expect(lifecycle.revoked).toContain(before);
  expect(lifecycle.revoked).not.toContain(after);
  await expect.poll(() => page.locator("#look-hero-img").evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBeGreaterThan(0);
});

test("a preview throttle stays neutral while a decode refusal still blocks Next", async ({ page }) => {
  let status: number | null = null;
  await page.route("**/api/oneshot/qr*", (route) => status === null
    ? route.continue()
    : route.fulfill({ status, body: status === 429 ? "too many QR requests — try again soon" : "QR didn't decode cleanly." }));
  await reachLookStep(page);
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i, { timeout: 5000 });

  status = 429;
  await page.locator("#look-presets .preset").nth(1).click();
  await expect(page.locator("#look-scan-badge")).toContainText("Too many previews right now — wait a moment and try again.");
  await expect(page.locator("#look-scan-badge")).not.toHaveClass(/\bbad\b/);
  await expect(page.locator("#wiz-next")).toBeEnabled();

  status = 422;
  await page.locator("#look-presets .preset").nth(2).click();
  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#look-scan-badge")).toContainText("QR didn't decode cleanly.");
  await expect(page.locator("#wiz-next")).toBeDisabled();
});

test("the publish payload carries the selected Ink pair", async ({ page }) => {
  await reachLookStep(page);
  await page.locator("#look-presets .preset").nth(1).click();
  await expect(page.locator("#wiz-next")).toBeEnabled();
  await page.locator("#wiz-next").click(); // -> step-publish
  await expect(page.locator("#step-publish")).toBeVisible();

  let capturedBody: any;
  await page.route("**/api/publish", async (route) => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ checkoutUrl: "https://checkout.stripe.test/e2e" }) });
  });

  await page.locator("#publish").click();
  await expect.poll(() => capturedBody).toBeTruthy();
  expect(capturedBody.snapshot.qrDark).toMatch(/^#[0-9a-f]{6}$/i);
  expect(capturedBody.snapshot.qrLight).toMatch(/^#[0-9a-f]{6}$/i);
  expect(capturedBody.snapshot.qrLogoKey).toBeUndefined();
});

test("desktop keeps the look controls and Next in one compact group", async ({ page }) => {
  await page.setViewportSize({ width: 1136, height: 1136 });
  await reachLookStep(page);
  const palette = page.locator("#look-presets");
  const next = page.locator("#wiz-next");
  const wizard = page.locator(".wiz");
  const preview = page.locator(".preview-section");
  const gap = await palette.evaluate((el, nextEl) =>
    (nextEl as HTMLElement).getBoundingClientRect().top - el.getBoundingClientRect().bottom,
    await next.elementHandle(),
  );
  const [wizardBox, previewBox, nextBox] = await Promise.all([
    wizard.boundingBox(),
    preview.boundingBox(),
    next.boundingBox(),
  ]);
  expect(gap).toBeLessThanOrEqual(64);
  expect(wizardBox).not.toBeNull();
  expect(previewBox).not.toBeNull();
  expect(nextBox).not.toBeNull();
  expect(wizardBox!.height).toBeLessThan(600);
  expect(wizardBox!.y + wizardBox!.height - (nextBox!.y + nextBox!.height))
    .toBeLessThanOrEqual(40);
});

test("a long desktop Find step stays viewport-bounded with internal scrolling", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1136, height: 844 });
  await page.goto("/new");
  await page.locator("#slug").fill(`e2e-long-find-${Date.now().toString(36)}`);
  await page.locator("#name").fill("Long Find Stall");
  await page.locator("#wiz-next").click();
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-find")).toBeVisible();
  for (let i = 1; i < 10; i++) await page.locator("#addlink").click();

  const [wizardBox, previewBox, scrollBox] = await Promise.all([
    page.locator(".wiz").boundingBox(),
    page.locator(".preview-section").boundingBox(),
    page.locator("#step-find .step-scroll").boundingBox(),
  ]);
  expect(wizardBox).not.toBeNull();
  expect(previewBox).not.toBeNull();
  expect(scrollBox).not.toBeNull();
  expect(Math.abs(wizardBox!.height - previewBox!.height)).toBeLessThanOrEqual(2);
  expect(await page.locator("#step-find .step-scroll").evaluate(
    (el) => el.scrollHeight > el.clientHeight,
  )).toBe(true);
  await expect(page.locator("#wiz-next")).toBeInViewport();
  expect(await page.evaluate(() =>
    document.documentElement.scrollHeight <= document.documentElement.clientHeight
  )).toBe(true);
});

test("Look and Publish show one printable QR and only the phone in the right rail", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1136, height: 1136 });
  await reachLookStep(page);

  await expect(page.getByRole("heading", { name: "QR Preview" })).toBeHidden();
  await expect(page.locator(".qr-wrapper")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Your page" })).toBeVisible();
  await expect(page.locator("#phone-preview")).toBeVisible();
  await expect(page.locator('img[alt="Your printable QR code"]:visible')).toHaveCount(1);
  const lookPhone = await page.locator("#phone-preview").boundingBox();
  const lookCard = await page.locator(".preview-section .qr-card").boundingBox();
  const lookRail = await page.locator(".preview-section").boundingBox();
  expect(lookPhone).not.toBeNull();
  expect(lookCard).not.toBeNull();
  expect(lookRail).not.toBeNull();
  expect(lookCard!.y + lookCard!.height - (lookPhone!.y + lookPhone!.height))
    .toBeLessThanOrEqual(24);
  expect(Math.abs(lookRail!.height - lookCard!.height)).toBeLessThanOrEqual(2);

  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-publish")).toBeVisible();
  await expect(page.getByRole("heading", { name: "QR Preview" })).toBeHidden();
  await expect(page.locator(".qr-wrapper")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Your page" })).toBeVisible();
  await expect(page.locator('img[alt="Your printable QR code"]:visible')).toHaveCount(1);
  const publishPhone = await page.locator("#phone-preview").boundingBox();
  const publishCard = await page.locator(".preview-section .qr-card").boundingBox();
  expect(publishPhone).not.toBeNull();
  expect(publishCard).not.toBeNull();
  expect(publishCard!.y + publishCard!.height - (publishPhone!.y + publishPhone!.height))
    .toBeLessThanOrEqual(24);
});

test("the sidebar QR preview actually renders after a slug is typed", async ({
  page,
}) => {
  await page.goto("/new");
  const initialPlaceholderStyle = await page.locator("#qrpreview .placeholder-text")
    .evaluate((el) => ({
      color: getComputedStyle(el).color,
      backgroundColor: getComputedStyle(el.closest(".qr-wrapper")!).backgroundColor,
      fontSize: getComputedStyle(el).fontSize,
    }));
  const slug = `e2e-prev-${Date.now().toString(36)}`;
  await page.locator("#slug").fill(slug);
  await page.locator("#name").fill("Preview Test Stall");
  await expect(page.getByRole("heading", { name: "QR Preview" })).toBeVisible();
  await expect(page.locator(".qr-wrapper")).toBeVisible();
  const img = page.locator("#qrpreview img");
  await expect(img).toBeVisible({ timeout: 10_000 });
  await expect.poll(() =>
    img.evaluate((i) => (i as HTMLImageElement).naturalWidth)
  ).toBeGreaterThan(0);
  await page.locator("#slug").clear();
  const restoredPlaceholder = page.locator("#qrpreview .placeholder-text");
  await expect(restoredPlaceholder).toBeVisible();
  expect(await restoredPlaceholder.evaluate((el) => ({
    color: getComputedStyle(el).color,
    backgroundColor: getComputedStyle(el.closest(".qr-wrapper")!).backgroundColor,
    fontSize: getComputedStyle(el).fontSize,
  }))).toEqual(initialPlaceholderStyle);
  expect(initialPlaceholderStyle.fontSize).toBe("13px");
  expect(contrastRatio(initialPlaceholderStyle.color, initialPlaceholderStyle.backgroundColor))
    .toBeGreaterThanOrEqual(4.5);
});

test("the look-step hero image renders real pixels (CSP blob regression net)", async ({
  page,
}) => {
  await reachLookStep(page);
  const hero = page.locator("#look-hero-img");
  await expect(hero).toBeVisible({ timeout: 10_000 });
  await expect.poll(() =>
    hero.evaluate((i) => (i as HTMLImageElement).naturalWidth)
  , { timeout: 10_000 }).toBeGreaterThan(0);
});

test("a My brand upload failure leaves Ink active and keeps the hero intact", async ({ page }) => {
  await reachLookStep(page);
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "That image didn't decode cleanly." }) })
  );

  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);
  await page.locator("#look-lk-brand").click();
  await expect(page.locator("#look-logo-change")).toHaveText("Choose logo");
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#look-logo-change").click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbad\b/, { timeout: 5000 });
  await expect(page.locator("#look-scan-badge")).toContainText(/didn't decode cleanly/i);
  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);
  await expect(page.locator("#look-lk-brand")).not.toHaveClass(/active/);
  await expect(page.locator("#look-hero-img")).not.toHaveClass(/dim/);
  // Ink was already valid before the attempt — Next isn't blocked by it failing.
  await expect(page.locator("#wiz-next")).toBeEnabled();
});

test("My brand selects brand mode without opening the file chooser", async ({ page }) => {
  const qrRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/oneshot/qr")) qrRequests.push(request.url());
  });
  await page.route("**/api/oneshot/qr*", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG })
  );
  await reachLookStep(page);
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await page.waitForTimeout(600); // let the slug availability debounce finish
  const requestCount = qrRequests.length;
  let chooserCount = 0;
  page.on("filechooser", () => { chooserCount++; });

  await page.locator("#look-lk-brand").click();

  expect(chooserCount).toBe(0);
  await expect(page.locator("#look-lk-brand")).toHaveClass(/active/);
  await expect(page.locator("#look-logo-change")).toBeVisible();
  await expect(page.locator("#look-logo-change")).toHaveText("Choose logo");
  await expect(page.locator("#look-caption")).toHaveText("Choose a logo to continue.");
  await expect(page.locator("#look-scan-badge")).toBeHidden();
  await expect(page.locator("#wiz-next")).toBeDisabled();
  await expect(page.locator("#look-logo-file")).toHaveAttribute("accept", "image/*,.svg");
  await page.waitForTimeout(100);
  expect(qrRequests).toHaveLength(requestCount);
});

test("Choose logo opens upload and becomes Change logo only after verification", async ({ page }) => {
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ key: "oneshot-pending/e2e-brand.png" }),
    })
  );
  await page.route("**/api/oneshot/qr*", (route) => {
    const url = new URL(route.request().url());
    return url.searchParams.has("logo_key")
      ? route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG })
      : route.continue();
  });
  await reachLookStep(page);

  await page.locator("#look-lk-brand").click();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#look-logo-change").click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect(page.locator("#look-lk-brand")).toHaveClass(/active/, { timeout: 5000 });
  await expect(page.locator("#look-lk-ink")).not.toHaveClass(/active/);
  await expect(page.locator("#look-logo-change")).toBeVisible();
  await expect(page.locator("#look-logo-change")).toHaveText("Change logo");
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
});

test("Next stays gated until the uploaded logo QR is verified", async ({ page }) => {
  let releaseLogoQr!: () => void;
  let logoQrStarted = false;
  const logoQrGate = new Promise<void>((resolve) => { releaseLogoQr = resolve; });
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ key: "oneshot-pending/e2e-delayed-brand.png" }),
    })
  );
  await page.route("**/api/oneshot/qr*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("logo_key")) {
      return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
    }
    logoQrStarted = true;
    await logoQrGate;
    return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
  });
  await reachLookStep(page);
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await page.locator("#look-lk-brand").click();
  await page.evaluate(() => {
    const next = document.querySelector<HTMLButtonElement>("#wiz-next")!;
    (window as any).__nextEnabledWhileLogoPending = false;
    (window as any).__nextGateObserver = new MutationObserver(() => {
      if (!next.disabled) (window as any).__nextEnabledWhileLogoPending = true;
    });
    (window as any).__nextGateObserver.observe(next, {
      attributes: true,
      attributeFilter: ["disabled"],
    });
  });
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#look-logo-change").click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect.poll(() => logoQrStarted).toBe(true);
  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbusy\b/);
  await expect(page.locator("#look-scan-badge")).toContainText("Verifying your logo…");
  await expect(page.locator("#wiz-next")).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__nextEnabledWhileLogoPending))
    .toBe(false);
  await page.locator("#wiz-next").evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator("#step-look")).toBeVisible();

  releaseLogoQr();
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await expect(page.locator("#wiz-next")).toBeEnabled();
});

test("a restored My brand draft gates Next before logo verification and stays gated on failure", async ({
  page,
}) => {
  await page.goto("/new");
  await page.evaluate(() => {
    sessionStorage.setItem("stallcode_draft", JSON.stringify({
      slug: "restored-brand-draft",
      name: "Restored Brand Stall",
      links: [{ type: "link", title: "", url: "", handle: "" }],
      plan: "yearly",
      step: 3,
      look: "brand",
      colorsDark: "#000000",
      colorsLight: "#ffffff",
      logoKey: "oneshot-pending/restored-brand.png",
    }));
  });

  let releaseLogoQr!: () => void;
  let logoQrStarted = false;
  let nextDisabledAtRequest: boolean | null = null;
  const logoQrGate = new Promise<void>((resolve) => { releaseLogoQr = resolve; });
  await page.route("**/api/oneshot/qr*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("logo_key")) {
      return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
    }
    nextDisabledAtRequest = await page.locator("#wiz-next").isDisabled();
    logoQrStarted = true;
    await logoQrGate;
    return route.fulfill({
      status: 503,
      contentType: "text/plain",
      body: "restored logo verification failed",
    });
  });

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("#step-look")).toBeVisible();
  await expect.poll(() => logoQrStarted).toBe(true);
  expect(nextDisabledAtRequest).toBe(true);
  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbusy\b/);
  await expect(page.locator("#look-scan-badge")).toContainText("Verifying your logo…");
  await expect(page.locator("#wiz-next")).toBeDisabled();

  releaseLogoQr();
  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#look-scan-badge")).toContainText("restored logo verification failed");
  await expect(page.locator("#wiz-next")).toBeDisabled();
});

test("a restored My brand publish draft stays gated until verification succeeds", async ({
  page,
}) => {
  await page.goto("/new");
  await page.evaluate(() => {
    sessionStorage.setItem("stallcode_draft", JSON.stringify({
      slug: "restored-brand-publish",
      name: "Restored Brand Publish Stall",
      links: [{ type: "link", title: "", url: "", handle: "" }],
      plan: "yearly",
      step: 4,
      look: "brand",
      colorsDark: "#000000",
      colorsLight: "#ffffff",
      logoKey: "oneshot-pending/restored-brand-publish.png",
    }));
  });

  let verificationAttempt = 0;
  let releaseFailure!: () => void;
  let releaseSuccess!: () => void;
  const failureGate = new Promise<void>((resolve) => { releaseFailure = resolve; });
  const successGate = new Promise<void>((resolve) => { releaseSuccess = resolve; });
  await page.route("**/api/oneshot/qr*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("logo_key") || route.request().resourceType() !== "fetch") {
      return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
    }
    verificationAttempt++;
    if (verificationAttempt === 1) {
      await failureGate;
      return route.fulfill({
        status: 503,
        contentType: "text/plain",
        body: "restored publish logo verification failed",
      });
    }
    await successGate;
    return route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
  });
  await page.route("**/api/availability*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ available: true }),
    })
  );

  let publishRequests = 0;
  await page.route("**/api/publish", (route) => {
    publishRequests++;
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "test stop" }),
    });
  });

  const publish = page.locator("#publish");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("#step-publish")).toBeVisible();
  await expect.poll(() => verificationAttempt).toBe(1);
  await expect(publish).toBeDisabled();
  await publish.dispatchEvent("click");
  await page.waitForTimeout(100);
  expect(publishRequests).toBe(0);

  releaseFailure();
  await expect(page.locator("#look-scan-badge")).toHaveClass(/\bbad\b/);
  await expect(publish).toBeDisabled();
  await publish.dispatchEvent("click");
  await page.waitForTimeout(100);
  expect(publishRequests).toBe(0);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("#step-publish")).toBeVisible();
  await expect.poll(() => verificationAttempt).toBe(2);
  await expect(publish).toBeDisabled();
  releaseSuccess();
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await expect(publish).toBeEnabled();

  await publish.click();
  await expect.poll(() => publishRequests).toBe(1);
});

test("canceling the logo picker restores the prior valid Ink look", async ({ page }) => {
  await page.route("**/api/oneshot/qr*", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG })
  );
  await reachLookStep(page);
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
  await page.locator("#look-lk-brand").click();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#look-logo-change").click();
  await chooserPromise;
  await page.locator("#look-logo-file").dispatchEvent("cancel");

  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/);
  await expect(page.locator("#look-lk-brand")).not.toHaveClass(/active/);
  await expect(page.locator("#wiz-next")).toBeEnabled();
  await expect(page.locator("#look-scan-badge")).toContainText(/verified scannable/i);
});

test("Choose logo remains a secondary 44px touch target at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await reachLookStep(page);
  await page.locator("#look-lk-brand").click();
  const button = page.locator("#look-logo-change");
  const box = await button.boundingBox();
  const styles = await button.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      backgroundColor: style.backgroundColor,
      borderWidth: style.borderTopWidth,
    };
  });

  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(styles.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(parseFloat(styles.borderWidth)).toBeGreaterThan(0);
});

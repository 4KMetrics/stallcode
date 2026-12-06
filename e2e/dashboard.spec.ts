import { expect, test, type BrowserContext } from "@playwright/test";
import { d1, mintSession } from "./seed";
import { STYLES } from "../src/lib/styles";
import { recordBlobUrls } from "./blob-url-recorder";
import { expectBoundedPngUploads, ONE_PIXEL_PNG } from "./logo-upload-contract";

// Signed-in dashboard suite. Reproduces the founder's real state: TWO booths (the
// booth switcher live), a theme saved on one, style-pack flag off (prod). BUG 1 —
// "QR dies, nothing works" — is a client-JS crash that only surfaces in a browser;
// these render /app for real and assert zero pageerrors + live handlers.

const U = "u_e2e_dash";
const FUTURE = Date.now() + 1_000_000_000_000; // ~31yr out — stays 'active', never frozen

// bp1 = default landing (newest created_at, subscribed, NO theme, ONE link).
// bp2 = subscribed, theme saved (#22c55e / light) — exercises the theme SSR round-trip.
// bp3 = subscribed, cancel scheduled (cancel_reason='user', still active) — the
//       reload-survival state for the "cancels on <date>" notice.
test.beforeAll(async () => {
  d1(
    [
      `DELETE FROM scan_events WHERE page_id IN ('bp_e2e_1','bp_e2e_2','bp_e2e_3');`,
      `DELETE FROM link_blocks WHERE page_id IN ('bp_e2e_1','bp_e2e_2','bp_e2e_3');`,
      `DELETE FROM booth_pages WHERE user_id='${U}';`,
      `DELETE FROM users WHERE id='${U}';`,
      `INSERT INTO users (id,email,created_at,session_epoch,provisional_epoch) VALUES ('${U}','e2e-dash@example.com',0,0,0);`,
      `INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,stripe_subscription_id,style_pack_unlocked,created_at,updated_at) VALUES ('bp_e2e_1','${U}','e2e-booth-one','E2E Booth One','','active',${FUTURE},'sub_e2e_1',1,3000,3000);`,
      `INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,stripe_subscription_id,theme_accent,theme_bg,created_at,updated_at) VALUES ('bp_e2e_2','${U}','e2e-booth-two','E2E Booth Two','','active',${FUTURE},'sub_e2e_2','#22c55e','light',2000,2000);`,
      `INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,stripe_subscription_id,cancel_reason,created_at,updated_at) VALUES ('bp_e2e_3','${U}','e2e-cancel-sched','E2E Cancel Sched','','active',${FUTURE},'sub_e2e_3','user',1000,1000);`,
      `INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES ('lb_e2e_1','bp_e2e_1','link',0,'{"title":"My Shop","url":"https://example.com"}',0);`,
    ].join("\n")
  );
});

async function login(context: BrowserContext, baseURL: string) {
  const value = await mintSession(U);
  // baseURL is https (see playwright.config) so the `__Host-` Secure cookie is
  // accepted + sent by both Chromium and WebKit; url (not domain+path) => host-only
  // + path "/", which the `__Host-` prefix requires.
  await context.addCookies([
    { name: "__Host-session", value, url: baseURL, httpOnly: true, secure: true, sameSite: "Lax" },
  ]);
}

// BUG 1 (CRITICAL): the QR renders and every control stays live — no single
// null-ref takes out the whole inline script.
test("dashboard loads with zero pageerrors, a live QR, and responsive controls", async ({
  page,
  context,
  baseURL,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await login(context, baseURL!);
  await page.goto("/app");

  // (a) No uncaught client exception killed the script.
  expect(errors, `unexpected pageerror(s): ${errors.join(" | ")}`).toEqual([]);

  // We are actually signed in (title card, not the sign-in panel).
  await expect(page.getByRole("heading", { name: /Edit/ })).toBeVisible();

  // (b) The QR image actually loaded (broken-img icon => naturalWidth 0).
  await expect
    .poll(() =>
      page.locator(".qr-img").evaluate((i: HTMLImageElement) => i.naturalWidth)
    )
    .toBeGreaterThan(0);

  // (c) Download format/size controls are wired: switching to SVG disables size
  // and rewrites the download href (proves that IIFE ran, not a dead handler).
  await expect(page.locator("#dlSize")).toBeEnabled();
  await page.locator("#dlFormat").selectOption("svg");
  await expect(page.locator("#dlSize")).toBeDisabled();
  await expect(page.locator("#dlBtn")).toHaveAttribute("href", /format=svg/);

  // (c) The Links editor handler is alive: one seeded row + Add makes two.
  await expect(page.locator(".link-item")).toHaveCount(1);
  await page.locator("#add").click();
  await expect(page.locator(".link-item")).toHaveCount(2);

  // (c) Save Changes responds (writes links to D1 locally, no Stripe needed).
  await page.locator("#save").click();
  await expect(page.locator("#msg")).toHaveText(/Saved/);
});

// Two customer modes only: Ink owns color; My brand owns verified logo upload.
test("the look section renders a hero with real pixels, and the save bar appears on change", async ({
  page,
  context,
  baseURL,
}) => {
  await recordBlobUrls(page);
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");

  await expect(page.locator("#lookPills .lk")).toHaveText(["Ink", "My brand"]);
  await expect(page.locator("#lookLkBrand")).toBeVisible();
  await expect(page.locator("#lookLkInk")).toHaveClass(/active/); // bp_e2e_1 has no saved look
  await expect(page.locator("#lookColorsPanel")).toBeVisible();
  await expect(page.locator("#lookColorsPanel input[type=color]")).toHaveCount(0);
  await expect(page.locator("#lookPresets .preset")).toHaveCount(11);

  // The hero is a real /api/qr render — a broken img would be naturalWidth 0.
  await expect
    .poll(() => page.locator("#lookHeroImg").evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBeGreaterThan(0);
  await expect(page.locator("#lookScanBadge")).toContainText(/verified scannable/i, { timeout: 5000 });

  const bar = page.locator("#lookBar");
  await expect(bar).toBeHidden();

  const before = await page.locator("#lookHeroImg").getAttribute("src");
  await page.locator("#lookPresets .preset").nth(1).click();
  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
  await expect(bar).toBeVisible();
  // Picking an Ink color actually re-renders the hero, not just the controls.
  await expect.poll(() => page.locator("#lookHeroImg").getAttribute("src")).not.toBe(before);
  const after = await page.locator("#lookHeroImg").getAttribute("src");
  const lifecycle = await page.evaluate(() => (window as any).__blobUrlLog);
  expect(lifecycle.revoked).toContain(before);
  expect(lifecycle.revoked).not.toContain(after);
  await expect.poll(() => page.locator("#lookHeroImg").evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBeGreaterThan(0);

  await page.locator("#lookRevert").click();
  await expect(bar).toBeHidden();
  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
});

test("dashboard Ink swatches are named 44px targets without 320px overflow", async ({
  page,
  context,
  baseURL,
}) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");
  const swatches = page.locator("#lookPresets .preset");
  expect(await swatches.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("aria-label"))))
    .toEqual(STYLES.map((style) => `Use ${style.name} ink`));
  expect(await swatches.evaluateAll((buttons) =>
    buttons.every((button) => !button.getAttribute("aria-label")?.includes("#"))))
    .toBe(true);
  // Polled: under parallel load the first read can land before layout settles.
  await expect.poll(() => swatches.evaluateAll((buttons) =>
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

test("a preview throttle stays neutral while a decode refusal still blocks Save", async ({
  page,
  context,
  baseURL,
}) => {
  let status: number | null = null;
  await page.route("**/api/qr*", (route) => {
    const candidate = new URL(route.request().url()).searchParams.has("dark");
    return !candidate || status === null
      ? route.continue()
      : route.fulfill({ status, body: status === 429 ? "too many QR requests — try again soon" : "QR didn't decode cleanly." });
  });
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");
  await expect(page.locator("#lookScanBadge")).toContainText(/verified scannable/i, { timeout: 5000 });

  status = 429;
  await page.locator("#lookPresets .preset").nth(1).click();
  await expect(page.locator("#lookScanBadge")).toContainText("Too many previews right now — wait a moment and try again.");
  await expect(page.locator("#lookScanBadge")).not.toHaveClass(/\bbad\b/);
  await expect(page.locator("#lookSave")).toBeEnabled();

  status = 422;
  await page.locator("#lookPresets .preset").nth(2).click();
  await expect(page.locator("#lookScanBadge")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#lookScanBadge")).toContainText("QR didn't decode cleanly.");
  await expect(page.locator("#lookSave")).toBeDisabled();
});

test("the dashboard does not harvest website colors or override Ink", async ({
  page,
  context,
  baseURL,
}) => {
  let harvests = 0;
  await page.route("**/api/oneshot/theme-suggest*", async (route) => {
    harvests++;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ found: true }) });
  });
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");

  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
  expect(harvests).toBe(0);
});

test("the dashboard shared transcoder uploads bounded PNGs", async ({ page, context, baseURL }) => {
  await expectBoundedPngUploads({
    page,
    prepare: async () => {
      await login(context, baseURL!);
      await page.goto("/app?b=bp_e2e_1");
    },
    input: "#lookLogoFile",
    badge: "#lookScanBadge",
  });
});

// "My logo" 3-state flow (scratch/design-cards/qr-logo-state.html): a
// server-rejected upload reverts the hero/pill to whatever was active before
// the attempt — the hero never shows a broken state — with a red status.
test("a logo upload failure reverts the look and keeps the hero intact", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.route("**/api/oneshot/logo", (route) =>
    route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "That image didn't decode cleanly." }) })
  );
  await page.goto("/app?b=bp_e2e_1");

  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
  await page.locator("#lookLogoFile").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: ONE_PIXEL_PNG });

  await expect(page.locator("#lookScanBadge")).toHaveClass(/\bbad\b/, { timeout: 5000 });
  await expect(page.locator("#lookScanBadge")).toContainText(/didn't decode cleanly/i);
  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
  await expect(page.locator("#lookLkBrand")).not.toHaveClass(/active/);
  await expect(page.locator("#lookHeroImg")).not.toHaveClass(/dim/);
  // No change was made (reverted straight back to the saved look) — Save stays gated shut.
  await expect(page.locator("#lookBar")).toBeHidden();
});

// Saving actually persists (POST /api/qr-look) and survives the reload.
test("saving a look reloads and the persisted look comes back active", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");

  await page.locator("#lookPresets .preset").nth(1).click();
  await expect(page.locator("#lookBar")).toBeVisible();

  const reloaded = page.waitForEvent("load");
  await page.locator("#lookSave").click();
  await reloaded;

  await expect(page.locator("#lookLkInk")).toHaveClass(/active/);
  await expect(page.locator("#lookBar")).toBeHidden();

  // Review fix: the post-save reload carries ?lookSaved=<ts>, which the SSR turns
  // into a ?t= cache-buster on the QR image/download srcs — beats the vendor's
  // OWN browser disk cache on this one reload (the deterministic slug-only URL
  // would otherwise look identical to what was cached before the save).
  await expect(page).toHaveURL(/lookSaved=\d+/);
  await expect(page.locator(".qr-img")).toHaveAttribute("src", /[?&]t=\d+/);
  await expect(page.locator("#dlBtn")).toHaveAttribute("href", /[?&]t=\d+/);
});

// BUG 4: the booth switcher swaps which booth is edited — title + QR caption/slug.
test("booth switcher scopes the QR caption and edit title to ?b", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);

  await page.goto("/app?b=bp_e2e_1");
  await expect(page.getByRole("heading", { name: /E2E Booth One/ })).toBeVisible();
  await expect(page.locator(".qr-caption")).toContainText("e2e-booth-one");

  await page.goto("/app?b=bp_e2e_2");
  await expect(page.getByRole("heading", { name: /E2E Booth Two/ })).toBeVisible();
  await expect(page.locator(".qr-caption")).toContainText("e2e-booth-two");
  await expect(page.locator(".qr-img")).toHaveAttribute("src", /slug=e2e-booth-two/);

  // Three booths + "New booth" are reachable as pills.
  await expect(page.locator(".booth-switcher .booth-pill")).toHaveCount(4);
});

// BUG 2 (SSR half): a previously-saved theme round-trips into the controls on load.
test("a saved theme round-trips into the SSR'd controls", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  // bp2 was saved as #22c55e / light — the controls must reflect that on load.
  await page.goto("/app?b=bp_e2e_2");
  await expect(page.locator("#themeAccent")).toHaveValue("#22c55e");
  await expect(page.locator("#themeBg")).toHaveValue("light");
});

// BUG 2 (reload half): Save reloads so the just-saved value round-trips from D1
// via SSR (the old handler flashed "Saved" but nothing on the page changed).
test("saving the theme reloads and the persisted value comes back", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_2");

  await page.locator("#themeAccent").evaluate((el: HTMLInputElement) => {
    el.value = "#ff0000";
    el.dispatchEvent(new Event("input", { bubbles: true })); // reveals the save bar
  });
  await expect(page.locator("#themeBar")).toBeVisible();
  // waitForEvent("load") resolves only if Save actually triggers a reload — on the
  // old (no-reload) handler this times out, which is the point.
  const reloaded = page.waitForEvent("load");
  await page.locator("#themeSave").click();
  await reloaded;
  await expect(page.locator("#themeAccent")).toHaveValue("#ff0000");
});

// BUG 3: signed-in header has an Account menu carrying billing/cancel/logout; the
// title card no longer crams them; the static "Sign in" link is gone for a vendor.
test("signed-in header shows an Account menu with billing, cancel, and logout", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");

  const menu = page.locator(".site-header .account-menu");
  await expect(menu).toBeVisible();
  // A <details> menu — open it to reveal the actions.
  await menu.locator("summary").click();
  await expect(menu.getByRole("button", { name: /Manage billing/i })).toBeVisible();
  await expect(menu.getByRole("button", { name: /Cancel subscription/i })).toBeVisible();
  await expect(menu.getByRole("button", { name: /Log out/i })).toBeVisible();

  // The static "Sign in" link must NOT show for a signed-in vendor.
  await expect(page.locator(".site-header .signin-link")).toHaveCount(0);

  // Billing/logout moved OUT of the title card's meta strip.
  await expect(page.locator(".header-meta #manageBilling")).toHaveCount(0);
  await expect(page.locator(".header-meta .logout-form")).toHaveCount(0);
  // The title card keeps Total Scans.
  await expect(page.locator(".header-meta .stats-badge")).toBeVisible();
});

// Public pages keep the plain "Sign in" link; /app never shows it (you're
// either ON the sign-in page or signed in — founder catch 2026-07-19).
test("public pages show the Sign in link; the dashboard never does", async ({
  page,
}) => {
  await page.goto("/app");
  await expect(page.locator(".site-header .signin-link")).toHaveCount(0);
  await expect(page.locator(".site-header .account-menu")).toHaveCount(0);

  await page.goto("/");
  await expect(page.locator(".site-header .signin-link")).toBeVisible();
});

// BUG 3c: a booth whose subscription is already scheduled to cancel shows a
// "cancels on <date>" notice instead of the Cancel button — and survives reload.
test("cancel-scheduled booth shows a cancels-on notice, not the button", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_3");

  await expect(page.getByText(/set to cancel on/i)).toBeVisible();

  const menu = page.locator(".site-header .account-menu");
  await menu.locator("summary").click();
  await expect(menu.getByRole("button", { name: /Cancel subscription/i })).toHaveCount(0);

  // Survives a reload (state read from D1, not just client memory).
  await page.reload();
  await expect(page.getByText(/set to cancel on/i)).toBeVisible();
});

// Booth layout v2: the editor mirrors the live page's grouping — payments
// under "Pay with", the rest under "Find us" — and a row visibly jumps
// sections the moment its type changes. data-i must keep pointing at the
// ORIGINAL array index so edits land on the right row after the display-only
// reorder (the corruption mode the review flagged).
test("links editor groups payments first, hints the first-link rule, rows jump on type change", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  // bp1 has one plain link — no payments, so no group labels; the hint shows.
  await expect(page.locator(".editor-hint")).toHaveText(/first link shows as the main button/i);
  await expect(page.locator(".editor-group-label")).toHaveCount(0);

  // Flip the row's type to Venmo: the "Pay with" label appears around it.
  await page.locator(".link-type").first().selectOption("venmo");
  await expect(page.locator(".editor-group-label")).toHaveCount(1);
  await expect(page.locator(".editor-group-label").first()).toHaveText("Pay with");

  // Add a plain-link row: it lands under a "Find us" label, AFTER the payment
  // row, and its inputs carry the ORIGINAL array index (1) in data-i.
  await page.locator("#add").click();
  await expect(page.locator(".editor-group-label")).toHaveCount(2);
  expect(await page.locator(".editor-group-label").allTextContents()).toEqual(["Pay with", "Find us"]);
  const rows = page.locator(".link-item");
  await expect(rows.first().locator(".link-type")).toHaveValue("venmo");
  await expect(rows.nth(1).locator('input[data-k="title"]')).toHaveAttribute("data-i", "1");

  // Flip the payment row back to a plain link: labels disappear (no payments).
  await page.locator(".link-type").first().selectOption("link");
  await expect(page.locator(".editor-group-label")).toHaveCount(0);
});

// The editor rows are built by inline JS, so their styles MUST be :global() —
// scoped Astro CSS never matches injected DOM. This burned the founder once
// (naked rows + tofu remove buttons); computed-style assertions keep it fixed.
test("editor rows render as styled cards with a working per-row remove", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  // The row card actually received its CSS (scoped styles don't apply to
  // injected DOM — position:relative is the anchor for the remove button).
  const row = page.locator(".link-item").first();
  expect(await row.evaluate((el) => getComputedStyle(el).position)).toBe("relative");

  // Remove is an SVG icon (no font-dependent glyph), visible at rest (no
  // hover-reveal on touch devices).
  const remove = row.locator(".remove-link");
  await expect(remove.locator("svg")).toHaveCount(1);
  expect(await remove.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");

  // Deleting the SECOND row removes the second row — guards the
  // e.target-vs-currentTarget trap once the button contains an SVG child.
  await page.locator("#add").click();
  await page.locator('.link-item input[data-k="title"]').nth(1).fill("Second row");
  await expect(page.locator(".link-item")).toHaveCount(2);
  await page.locator(".link-item").nth(1).locator(".remove-link").click();
  await expect(page.locator(".link-item")).toHaveCount(1);
  await expect(page.locator('.link-item input[data-k="title"]').first()).not.toHaveValue("Second row");
});

// Craft batch 3: rows carry live brand identity — stripe + mark detected from
// the url host AS THE VENDOR TYPES (the editor is its own preview).
test("editor rows detect brands live: an instagram URL turns the row Instagram", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  const row = page.locator(".link-item").first();
  // Seeded row is a generic example.com link — no brand mark.
  await expect(row.locator(".editor-row-icon svg")).toHaveCount(0);

  await row.locator('input[data-k="url"]').fill("https://instagram.com/gruesse");
  await expect(row.locator(".editor-row-icon svg")).toHaveCount(1);
  expect(await row.evaluate((el) => getComputedStyle(el).borderLeftColor)).toBe("rgb(228, 64, 95)");
});

// Craft batch 5: order is semantic (first link = main button) — explicit
// chevrons move rows; the swap must land on the right array entries.
test("row chevrons reorder links: moving the second row up makes it first", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  await page.locator("#add").click();
  await page.locator('.link-item input[data-k="title"]').nth(1).fill("Second row");
  await page.locator(".link-item").nth(1).locator('.move-link[data-d="-1"]').click();
  await expect(page.locator('.link-item input[data-k="title"]').first()).toHaveValue("Second row");
});

// Review finding: chevrons used to swap RAW-array neighbors while rows
// display pay-first sorted — with a payment row in the mix, the visible
// neighbor wasn't the raw neighbor (dead-looking clicks silently mutating
// saved order). Moves are now display-relative and group-constrained.
test("reorder works across a payment row: display neighbors swap, groups are respected", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  // Rows: [0]=seeded link "My Shop", add [1]=venmo, add [2]=link "Bravo".
  await page.locator("#add").click();
  await page.locator(".link-type").nth(1).selectOption("venmo");
  await page.locator('.link-item input[data-k="handle"]').fill("gruessev");
  await page.locator("#add").click();
  await page.locator('.link-item input[data-k="title"]').nth(1).fill("Bravo");

  // Display: [venmo] then [My Shop, Bravo]. Move Bravo up: must swap with
  // My Shop (its DISPLAY neighbor in the same group), not the venmo row.
  const findRows = page.locator(".link-item").filter({ has: page.locator('input[data-k="title"]') });
  await findRows.nth(1).locator('.move-link[data-d="-1"]').click();
  await expect(page.locator('.link-item input[data-k="title"]').first()).toHaveValue("Bravo");

  // Moving the top find-us row further up (into the payment group) is a no-op.
  await page.locator(".link-item").filter({ has: page.locator('input[data-k="title"]') }).first()
    .locator('.move-link[data-d="-1"]').click();
  await expect(page.locator('.link-item input[data-k="title"]').first()).toHaveValue("Bravo");
});

// Appearance preview-before-save (plan-feat-appearance-preview.md): control
// changes render into the preview iframe; the contextual save bar appears only
// when dirty; Revert restores the saved theme and hides the bar.
test("appearance changes preview live and gate behind the save bar", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app");

  const bar = page.locator("#themeBar");
  await expect(bar).toBeHidden();
  // At-rest preview renders the real booth template.
  await expect(page.locator("#themePreview")).toHaveAttribute("srcdoc", /E2E Booth One/, { timeout: 10_000 });

  await page.locator("#themeBg").selectOption("light");
  await expect(bar).toBeVisible();
  await expect(page.locator("#themePreview")).toHaveAttribute("srcdoc", /light/, { timeout: 10_000 });

  await page.locator("#themeRevert").click();
  await expect(bar).toBeHidden();
});

test("dashboard validates and round-trips a Stripe Payment Link", async ({
  page,
  context,
  baseURL,
}) => {
  await login(context, baseURL!);
  await page.goto("/app?b=bp_e2e_1");

  const select = page.locator(".link-type").first();
  expect(await select.locator("option").allTextContents()).toEqual([
    "Link",
    "PayPal",
    "Venmo",
    "Stripe",
    "Cash App",
  ]);
  await select.selectOption("stripe");
  await expect(page.getByText("Stripe Payment Link", { exact: true }))
    .toBeVisible();
  await expect(page.getByText(
    "Use a link where customers choose the amount.",
    { exact: true },
  )).toBeVisible();

  const input = page.locator('input[data-pay-type="stripe"]');
  let linkRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/links") linkRequests++;
  });

  await input.fill("https://buy.stripe.com/test_dashboard_123");
  await expect(page.locator(".pay-link-error")).toBeVisible();
  await expect(page.locator(".pay-link-error")).toHaveText(
    "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
  );
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await page.locator("#save").click();
  expect(linkRequests).toBe(0);

  await input.fill("https://example.com/not-stripe");
  await page.locator("#save").click();
  await expect(page.locator(".pay-link-error")).toBeVisible();
  expect(linkRequests).toBe(0);

  const paymentLink = "https://buy.stripe.com/testabc";
  await input.fill(paymentLink);
  await expect(page.locator(".pay-link-error")).toBeHidden();
  await page.locator("#save").click();
  await expect(page.locator("#msg")).toHaveText(/Saved/);
  expect(linkRequests).toBe(1);

  await page.reload();
  await expect(page.locator('input[data-pay-type="stripe"]'))
    .toHaveValue(paymentLink);

  await page.goto("/e2e-booth-one");
  const row = page.locator("a.payrow.pay-stripe");
  await expect(row).toHaveAttribute("href", paymentLink);
  await expect(row).toHaveText("Card");
  await expect(row.locator('img[src="/icons/heroicons/credit-card.svg"]'))
    .toHaveCount(1);
  await expect(row.locator('img[src="/icons/heroicons/chevron-right.svg"]'))
    .toHaveCount(1);
  await expect(row).not.toContainText("Pay with Stripe");
  await expect(row).toHaveAttribute("target", "_blank");
  await expect(row).toHaveAttribute("rel", "noopener nofollow");
});

for (const width of [390, 1136]) {
  test(`dashboard contact card validates and round-trips at ${width}px`, async ({
    page,
    context,
    baseURL,
  }) => {
    d1("DELETE FROM link_blocks WHERE page_id='bp_e2e_1' AND type='contact';");
    await page.setViewportSize({ width, height: 844 });
    await login(context, baseURL!);
    await page.goto("/app?b=bp_e2e_1");

    const addContact = page.locator("#addcontact");
    await expect(addContact).toBeVisible();
    await addContact.click();

    const card = page.locator("#links-container .contact-card");
    await expect(card).toHaveCount(1);
    await expect(addContact).toBeHidden();
    await expect(card.locator(".link-type")).toHaveCount(0);
    await expect(card.locator("label")).toHaveText([
      "Contact name",
      "Phone",
      "Email",
      "Website",
    ]);

    const name = card.locator('input[data-k="name"]');
    const phone = card.locator('input[data-k="phone"]');
    const email = card.locator('input[data-k="email"]');
    const website = card.locator('input[data-k="website"]');
    await expect(email).toHaveValue("");

    let linkRequests = 0;
    let savedBody: any = null;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/api/links") return;
      linkRequests++;
      savedBody = request.postDataJSON();
    });

    await page.locator("#save").click();
    const contactError = card.locator(".contact-error");
    await expect(contactError).toBeVisible();
    await expect(contactError).toHaveAttribute("id", /^contact-error-\d+$/);
    const contactErrorId = await contactError.getAttribute("id");
    await expect(name).toHaveAttribute("aria-describedby", contactErrorId!);
    await expect(phone).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(email).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(website).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(name).toBeFocused();
    expect(linkRequests).toBe(0);

    await name.fill("Jordan Rivera");
    await page.locator("#save").click();
    await expect(name).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(phone).toHaveAttribute("aria-describedby", contactErrorId!);
    await expect(phone).toBeFocused();
    expect(linkRequests).toBe(0);

    await phone.fill("+1 (425) 555-0123");
    await expect(contactError).toBeHidden();
    await expect(phone).not.toHaveAttribute("aria-describedby", /.+/);
    await email.fill("jordan@example.com");
    await website.fill("https://example.com/contact");
    expect(await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth
    )).toBe(true);
    await expect(page.locator("#add")).toBeVisible();
    await expect(page.locator("#save")).toBeVisible();

    await page.locator("#save").click();
    await expect(page.locator("#msg")).toHaveText(/Saved/);
    expect(linkRequests).toBe(1);
    expect(savedBody.links).toContainEqual({
      type: "contact",
      name: "Jordan Rivera",
      phone: "+1 (425) 555-0123",
      email: "jordan@example.com",
      website: "https://example.com/contact",
    });

    await page.reload();
    const restored = page.locator("#links-container .contact-card");
    await expect(restored.locator('input[data-k="name"]')).toHaveValue("Jordan Rivera");
    await expect(restored.locator('input[data-k="phone"]')).toHaveValue("+1 (425) 555-0123");
    await expect(restored.locator('input[data-k="email"]')).toHaveValue("jordan@example.com");
    await expect(restored.locator('input[data-k="website"]')).toHaveValue("https://example.com/contact");

    await restored.locator(".remove-link").click();
    await expect(addContact).toBeVisible();
    await page.locator("#save").click();
    await expect(page.locator("#msg")).toHaveText(/Saved/);
    await page.reload();
    await expect(page.locator("#links-container .contact-card")).toHaveCount(0);
    await expect(addContact).toBeVisible();
  });
}

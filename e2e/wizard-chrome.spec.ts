import { expect, test } from "@playwright/test";

// Enclosed wizard chrome on /new (plan-feat-wizard-chrome.md): no competing
// Sign in CTA, an explicit labeled exit, visited-dot back-nav, and the
// wrong-door sign-in rescue on step 1 only.

test("the /new header is enclosed: no Sign in, exit link present", async ({
  page,
}) => {
  await page.goto("/new");
  await expect(page.locator(".site-header .signin-link")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Later/ })).toBeVisible();
});

test("step 1 shows the existing-vendor rescue link; step 2 hides it", async ({
  page,
}) => {
  await page.goto("/new");
  const hint = page.locator("#wiz-signin-hint");
  await expect(hint).toBeVisible();
  await expect(hint.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/app");

  // Advance: fill a fresh slug + name so the availability gate passes.
  const slug = `e2e-wiz-${Date.now().toString(36)}`;
  await page.locator("#slug").fill(slug);
  await page.locator("#name").fill("Chrome Test Stall");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();
  await expect(hint).toBeHidden();
});

test("visited dots tap back; future dots are locked", async ({ page }) => {
  await page.goto("/new");
  const dots = page.locator(".wiz-dots .dot");
  // 5 dots (Who/Pay/Find/Look/Publish); on step 1 nothing is visited: every dot disabled.
  await expect(dots).toHaveCount(5);
  for (let i = 0; i < 5; i++) await expect(dots.nth(i)).toBeDisabled();

  const slug = `e2e-wiz-${Date.now().toString(36)}x`;
  await page.locator("#slug").fill(slug);
  await page.locator("#name").fill("Chrome Test Stall");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();

  // Dot 1 is now visited (enabled); tapping returns to step 1 with data intact.
  await expect(dots.nth(0)).toBeEnabled();
  await expect(dots.nth(2)).toBeDisabled();
  await dots.nth(0).click();
  await expect(page.locator("#step-who")).toBeVisible();
  await expect(page.locator("#slug")).toHaveValue(slug);
});

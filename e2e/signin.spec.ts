import { expect, test } from "@playwright/test";

// Covers the email-code sign-in card on the logged-out dashboard
// (src/pages/app/index.astro; design: plan-feat-signin-minimal.md).

test("OTP request→verify transition swaps steps without claiming delivery", async ({
  page,
}) => {
  await page.goto("/app");

  await expect(page.locator("#signin-email-step")).toBeVisible();
  await expect(page.locator("#signin-code-step")).toBeHidden();
  // Research-mandated visible label (NN/g placeholder rule), not placeholder-only.
  await expect(page.locator("label[for=signin-email]")).toHaveText("Email");

  await page.locator("#otp-request input[name=email]").fill("vendor@example.com");
  await page.getByRole("button", { name: /Email me a code/i }).click();

  // Step 2 replaces step 1 wholesale. It names the address without claiming
  // delivery, because the public route cannot reveal account/provider state.
  await expect(page.locator("#signin-email-step")).toBeHidden();
  await expect(page.locator("#otp-verify input[name=code]")).toBeVisible();
  await expect(page.locator("#otp-verify-label")).toHaveText("vendor@example.com");
  await expect(page.locator("#otp-verify-label")).not.toContainText("sent");
});

test("OTP non-2xx stays on the email step with an honest retry message", async ({
  page,
}) => {
  await page.route("**/api/auth/otp/send", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ ok: false, error: "try_again" }),
  }));
  await page.goto("/app");
  await page.locator("#otp-request input[name=email]").fill("vendor@example.com");

  await page.getByRole("button", { name: /Email me a code/i }).click();

  await expect(page.locator("#signin-email-step")).toBeVisible();
  await expect(page.locator("#signin-code-step")).toBeHidden();
  await expect(page.locator("#otp-msg")).toHaveText(
    "Couldn't send the code right now — try again in a moment."
  );
  await expect(page.locator("#otp-msg")).toHaveClass(/error/);
  await expect(page.locator("#otp-verify-label")).not.toContainText("Code sent to");
});

test("A malformed code gets a clear red format message, not a native bubble", async ({
  page,
}) => {
  await page.goto("/app");

  await page.locator("#otp-request input[name=email]").fill("vendor@example.com");
  await page.getByRole("button", { name: /Email me a code/i }).click();

  await page.locator("#otp-verify input[name=code]").fill("12ab");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page.locator("#otp-msg")).toHaveText(
    "Enter the 6-digit code from your email."
  );
  await expect(page.locator("#otp-msg")).toHaveClass(/error/);
});

test("Resend stays on the code step with privacy-safe feedback", async ({ page }) => {
  await page.goto("/app");
  await page.locator("#otp-request input[name=email]").fill("vendor@example.com");
  await page.getByRole("button", { name: /Email me a code/i }).click();

  // First arrival at the code step shows NO status — the sub carries it.
  await expect(page.locator("#otp-msg")).toHaveText("");

  await page.getByRole("button", { name: "Resend code" }).click();

  // Still on the code step, without revealing account or provider state.
  await expect(page.locator("#otp-verify input[name=code]")).toBeVisible();
  await expect(page.locator("#otp-msg")).toHaveText(
    "Check your inbox. Got a code already? It still works."
  );
  await expect(page.locator("#otp-msg")).not.toHaveClass(/error/);
});

test("repeated code requests surface a privacy-safe wait hint (reload-surviving)", async ({
  page,
}) => {
  // The 4th send in 15 min is silently dropped server-side; a reload wipes the
  // form, so the client counts sends per-email in localStorage and, after a few,
  // gives useful wait guidance without revealing account or provider state.
  for (let i = 1; i <= 3; i++) {
    await page.goto("/app");
    await page.locator("#otp-request input[name=email]").fill("vendor@example.com");
    await page.getByRole("button", { name: /Email me a code/i }).click();
    await expect(page.locator("#signin-code-step")).toBeVisible();
  }
  await expect(page.locator("#otp-msg")).toHaveText(
    "Got a code? It still works. Check spam or wait 15 minutes."
  );
});

test("the header shows no 'Sign in' link on the sign-in page itself", async ({
  page,
}) => {
  await page.goto("/app");
  await expect(page.locator(".site-header .signin-link")).toHaveCount(0);
});

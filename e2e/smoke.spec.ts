import { expect, test } from "@playwright/test";

async function reachFindStep(page: import("@playwright/test").Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.goto("/new");
  await page.locator("#slug").fill(`contact-card-${width}`);
  await page.locator("#name").fill("Contact Card Booth");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-find")).toBeVisible();
}

for (const width of [390, 1136]) {
  test(`/new contact card journey works at ${width}px`, async ({ page }) => {
    await reachFindStep(page, width);

    const addContact = page.locator("#addcontact");
    await expect(addContact).toBeVisible();
    await addContact.click();

    const card = page.locator("#links-container .contact-card");
    await expect(card).toHaveCount(1);
    await expect(addContact).toBeHidden();
    await expect(card.getByText("Business card", { exact: true })).toBeVisible();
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
    await expect(name).toHaveAttribute("required", "");
    await expect(name).toHaveAttribute("maxlength", "100");
    await expect(phone).toHaveAttribute("type", "tel");
    await expect(phone).toHaveAttribute("maxlength", "30");
    await expect(email).toHaveAttribute("type", "email");
    await expect(email).toHaveAttribute("maxlength", "254");
    await expect(website).toHaveAttribute("type", "url");
    await expect(website).toHaveAttribute("maxlength", "2048");
    await expect(email).toHaveValue("");

    await page.locator("#wiz-next").click();
    await expect(page.locator("#step-find")).toBeVisible();
    const contactError = card.locator(".contact-error");
    await expect(contactError).toBeVisible();
    await expect(contactError).toHaveAttribute("id", /^contact-error-\d+$/);
    const contactErrorId = await contactError.getAttribute("id");
    await expect(name).toHaveAttribute("aria-describedby", contactErrorId!);
    await expect(phone).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(email).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(website).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(name).toBeFocused();

    await name.fill("Jordan Rivera");
    await page.locator("#wiz-next").click();
    await expect(page.locator("#step-find")).toBeVisible();
    await expect(name).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(phone).toHaveAttribute("aria-describedby", contactErrorId!);
    await expect(phone).toBeFocused();

    await phone.fill("+1 (425) 555-0123");
    await expect(contactError).toBeHidden();
    await expect(phone).not.toHaveAttribute("aria-describedby", /.+/);

    await card.locator(".remove-link").click();
    await expect(card).toHaveCount(0);
    await expect(addContact).toBeVisible();

    if (width === 390) {
      for (let i = 1; i < 10; i++) await page.locator("#addlink").click();
      await expect(page.locator("#links-container .link-item")).toHaveCount(10);
      await expect(page.locator("#addlink")).toBeDisabled();
      await expect(addContact).toBeDisabled();
      for (let i = 1; i < 10; i++) {
        await page.locator("#links-container .link-item").last().locator(".remove-link").click();
      }
    }

    await addContact.click();
    const restoredCard = page.locator("#links-container .contact-card");
    await restoredCard.locator('input[data-k="name"]').fill("Jordan Rivera");
    await restoredCard.locator('input[data-k="phone"]').fill("+1 (425) 555-0123");
    await restoredCard.locator('input[data-k="email"]').fill("jordan@example.com");
    await restoredCard.locator('input[data-k="website"]').fill("https://example.com/contact");

    await expect.poll(async () =>
      (await page.locator("#livepreview").getAttribute("srcdoc")) ?? ""
    ).toContain("Save contact");
    const preview = (await page.locator("#livepreview").getAttribute("srcdoc")) ?? "";
    expect(preview).not.toContain("preview.vcf");
    expect(preview).not.toContain('<a class="contact-row"');

    expect(await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth
    )).toBe(true);
    await expect(page.locator("#addlink")).toBeVisible();
    await expect(page.locator("#wiz-next")).toBeVisible();

    await page.locator("#wiz-next").click();
    await expect(page.locator("#step-look")).toBeVisible();
    await page.reload();
    await expect(page.locator("#step-look")).toBeVisible();
    await page.locator("#wiz-back").click();
    await expect(page.locator('input[data-k="name"]')).toHaveValue("Jordan Rivera");
    await expect(page.locator('input[data-k="email"]')).toHaveValue("jordan@example.com");

    await page.locator("#wiz-next").click();
    await expect(page.locator("#wiz-next")).toBeEnabled();
    await page.locator("#wiz-next").click();
    await expect(page.locator("#step-publish")).toBeVisible();

    let publishBody: any = null;
    await page.route("**/api/publish", async (route) => {
      publishBody = route.request().postDataJSON();
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "test stop" }),
      });
    });
    await page.locator("#publish").click();
    await expect.poll(() => publishBody).not.toBeNull();
    expect(publishBody.snapshot.links).toContainEqual({
      type: "contact",
      name: "Jordan Rivera",
      phone: "+1 (425) 555-0123",
      email: "jordan@example.com",
      website: "https://example.com/contact",
    });
  });
}

test("/new invalid publish recovery reveals and focuses the contact error", async ({
  page,
}) => {
  await reachFindStep(page, 390);
  await page.locator("#addcontact").click();
  await page.locator('input[data-k="name"]').fill("Jordan Rivera");

  // Reproduce a stale/crafted publish state: the card became incomplete after
  // Find us, so publish must return to that step without contacting the server.
  await page.evaluate(() => {
    history.pushState(null, "", "#publish");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.locator("#step-publish")).toBeVisible();

  let publishRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/publish") publishRequests++;
  });
  await page.locator("#publish").click();

  await expect(page.locator("#step-find")).toBeVisible();
  await expect(page.locator('input[data-k="phone"]')).toBeFocused();
  await expect(page.locator(".contact-error")).toBeVisible();
  expect(publishRequests).toBe(0);
});

// The bug this suite exists for: `.confirm-overlay{display:flex}` outranked the
// UA `[hidden]{display:none}` rule, so the confirmation modal rendered
// visible-but-empty on page load. Test (a) fails if that regresses.

test("/new opens on the WHO step with the wizard interactable", async ({
  page,
}) => {
  await page.goto("/new");

  // Step 1 visible and usable; later steps (and their publish CTA) hidden.
  await expect(page.locator("#step-who")).toBeVisible();
  await expect(page.locator("#slug")).toBeEditable();
  await expect(page.locator("#name")).toBeEditable();
  await expect(page.locator("#wiz-next")).toBeEnabled();
  await expect(page.locator("#step-publish")).toBeHidden();
  await expect(page.locator("#wiz-back")).toBeHidden();
});

test("desktop builder keeps the first CTA close and defers the empty page preview", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/new");

  const nameBox = await page.locator("#name").boundingBox();
  const nextBox = await page.locator("#wiz-next").boundingBox();
  const wizardBox = await page.locator(".wiz").boundingBox();
  const emptyPreviewBox = await page.locator(".preview-section").boundingBox();
  expect(nameBox).not.toBeNull();
  expect(nextBox).not.toBeNull();
  expect(wizardBox).not.toBeNull();
  expect(emptyPreviewBox).not.toBeNull();
  expect.soft(nextBox!.y - (nameBox!.y + nameBox!.height)).toBeLessThanOrEqual(64);
  expect.soft(wizardBox!.height).toBeLessThan(560);
  expect.soft(emptyPreviewBox!.height).toBeLessThan(560);

  const preview = page.locator(".preview-section");
  expect.soft(
    await preview.evaluate((el) => getComputedStyle(el).overflowY),
  ).not.toMatch(/^(auto|scroll)$/);
  await expect.soft(page.locator(".preview-title")).toBeHidden();
  await expect.soft(page.locator(".phone-frame")).toBeHidden();

  await page.locator("#name").fill("Jane's Honey & Wax");
  await expect(page.locator(".preview-title")).toBeVisible();
  await expect(page.locator(".phone-frame")).toBeVisible();
  const previewBox = await preview.boundingBox();
  const phoneBox = await page.locator(".phone-frame").boundingBox();
  expect(previewBox).not.toBeNull();
  expect(phoneBox).not.toBeNull();
  expect(phoneBox!.y + phoneBox!.height)
    .toBeLessThanOrEqual(previewBox!.y + previewBox!.height);

  expect(
    await page.locator("#step-pay .step-scroll").evaluate(
      (el) => getComputedStyle(el).overflowY,
    ),
  ).toBe("auto");
});

test("wizard walk: WHO → PAY → FIND → LOOK → PUBLISH shows the real page and a priced CTA", async ({
  page,
}) => {
  const slug = "janes-honey";
  const name = "Jane's Honey & Wax";

  await page.goto("/new");
  await page.locator("#slug").fill(slug);
  await page.locator("#name").fill(name);
  await page.locator("#wiz-next").click(); // WHO → PAY (fresh availability check)

  await expect(page.locator("#step-pay")).toBeVisible();
  // Add a Venmo block via its official-color chip; a handle row appears.
  await page.locator(".add-pay-btn.pay-venmo").click();
  await expect(page.locator("#pay-container .handle-input")).toBeVisible();
  await page.locator("#pay-container .handle-input").fill("janeshoney");
  await page.locator("#wiz-next").click(); // PAY → FIND

  await expect(page.locator("#step-find")).toBeVisible();
  await page.locator("#wiz-next").click(); // FIND → LOOK

  await expect(page.locator("#step-look")).toBeVisible();
  await expect(page.locator("#look-lk-ink")).toHaveClass(/active/); // no find-us link, no gate — Ink stays valid
  await page.locator("#wiz-next").click(); // LOOK → PUBLISH

  // The PUBLISH step IS the see-before-you-pay moment: the REAL printable QR
  // for their slug + a network-free content summary + a priced CTA.
  await expect(page.locator("#step-publish")).toBeVisible();
  await expect(page.locator("#cf-url")).toHaveText(`stallco.de/${slug}`);
  // The booth doesn't exist in D1 pre-publish, so the QR preview rides the same
  // ungated /api/oneshot/qr?url= endpoint the look step's own hero uses.
  await expect(page.locator("#cf-qr")).toHaveAttribute("src", new RegExp(`url=.*${slug}`));
  await expect(page.locator("#cf-qr")).toBeVisible();
  await expect(page.locator("#publish")).toHaveText(/\$\d/);

  // Back returns to LOOK, then FIND, with state intact (no Stripe click — no
  // Stripe locally).
  await page.locator("#wiz-back").click();
  await expect(page.locator("#step-look")).toBeVisible();
  await page.locator("#wiz-back").click();
  await expect(page.locator("#step-find")).toBeVisible();
});

test("mobile builder offers Stripe Payment Links in the approved order", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/new");
  await page.locator("#slug").fill("stripe-link-e2e");
  await page.locator("#name").fill("Stripe Link Test");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();

  const labels = await page.locator(".add-pay-btn").evaluateAll((buttons) =>
    buttons.map((button) => (button.textContent ?? "").trim().replace(/\s+/g, " "))
  );
  expect(labels).toEqual(["PayPal", "Venmo", "Stripe", "Cash App"]);
  await expect(page.locator(".pay-applecash")).toHaveCount(0);

  const cash = page.locator(".add-pay-btn.pay-cashapp");
  expect(await cash.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe("rgb(0, 214, 50)");
  expect(await cash.evaluate((el) => getComputedStyle(el).color))
    .toBe("rgb(0, 0, 0)");
  await expect(cash.locator("svg")).toHaveCount(1);

  await page.locator(".add-pay-btn.pay-stripe").click();
  const brand = page.locator("#pay-container .pay-row-brand");
  await expect(brand).toHaveText("Stripe Payment Link");
  expect(await brand.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      letterSpacing: style.letterSpacing,
      color: style.color,
      textTransform: style.textTransform,
    };
  })).toEqual({
    fontSize: "12px",
    fontWeight: "700",
    letterSpacing: "0.72px",
    color: "rgb(95, 99, 84)",
    textTransform: "uppercase",
  });
  await expect(page.locator("#pay-container .pay-row-help"))
    .toHaveText("Use a link where customers choose the amount.");

  const input = page.locator(
    '#pay-container input[data-pay-type="stripe"]',
  );
  await expect(input).toHaveAttribute(
    "placeholder",
    "https://buy.stripe.com/...",
  );
  await input.fill("https://buy.stripe.com/test_builder_123");
  await expect(page.locator("#pay-container .pay-link-error")).toBeVisible();
  await expect(page.locator("#pay-container .pay-link-error")).toHaveText(
    "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
  );
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();

  await input.fill("https://example.com/not-stripe");
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-pay")).toBeVisible();
  await expect(page.locator("#pay-container .pay-link-error")).toBeVisible();

  const paymentLink = "https://buy.stripe.com/testabc";
  await input.fill(paymentLink);
  await expect(page.locator("#pay-container .pay-link-error")).toBeHidden();
  await expect.poll(async () =>
    (await page.locator("#livepreview").getAttribute("srcdoc")) ?? ""
  ).toContain('<span class="pr-word">Card</span>');
  expect((await page.locator("#livepreview").getAttribute("srcdoc")) ?? "")
    .not.toContain("Card + wallets");

  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-find")).toBeVisible();
  await page.reload();
  await expect(page.locator("#step-find")).toBeVisible();
  await page.locator("#wiz-back").click();
  await expect(page.locator("#step-pay")).toBeVisible();
  await expect(page.locator(
    '#pay-container input[data-pay-type="stripe"]',
  )).toHaveValue(paymentLink);

  await page.locator("#wiz-next").click();
  await page.locator("#wiz-next").click();
  await page.locator("#wiz-next").click();
  await expect(page.locator("#step-publish")).toBeVisible();

  let publishBody: any = null;
  await page.route("**/api/publish", async (route) => {
    publishBody = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "test stop" }),
    });
  });
  await page.locator("#publish").click();
  await expect.poll(() => publishBody).not.toBeNull();
  expect(publishBody.snapshot.links).toContainEqual({
    type: "stripe",
    handle: paymentLink,
  });
});

test("desktop phone preview keeps the Stripe Card action on one line", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/new");
  await page.locator("#slug").fill("stripe-card-preview");
  await page.locator("#name").fill("Test");
  await page.locator("#wiz-next").click();
  await page.locator(".add-pay-btn.pay-stripe").click();
  await page.locator('#pay-container input[data-pay-type="stripe"]')
    .fill("https://buy.stripe.com/live_card_preview");

  const frame = page.frameLocator("#livepreview");
  const row = frame.locator(".pay-stripe");
  const label = row.locator(".pr-word");
  await expect(frame.locator(".pay-note")).toHaveText("Payments go directly to the vendor.");
  await expect(frame.locator(".pay-note")).toBeVisible();
  await expect(row).toBeVisible();
  await expect(label).toHaveText("Card");
  await expect(row.locator('img[src="/icons/heroicons/credit-card.svg"]'))
    .toHaveCount(1);
  await expect(row.locator('img[src="/icons/heroicons/chevron-right.svg"]'))
    .toHaveCount(1);

  const metrics = await label.evaluate((el) => {
    const style = getComputedStyle(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    return {
      lines: range.getClientRects().length,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(metrics.whiteSpace).toBe("nowrap");
  expect(metrics.lines).toBe(1);
  expect(await frame.locator(".paycard").evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  )).toBe("rgba(0, 0, 0, 0)");
  const footerGap = await frame.locator(".footer").evaluate(
    (el) => window.innerHeight - el.getBoundingClientRect().bottom,
  );
  expect(footerGap).toBeGreaterThanOrEqual(0);
  expect(footerGap).toBeLessThanOrEqual(48);
  // The document is exactly as tall as its content (main + the body's 40px
  // padding each side) or the viewport, whichever is larger: no phantom
  // overflow. In this 342px preview frame the wrapped pay note makes the
  // content itself a few px taller than the frame, so 0 is not the invariant.
  expect(await frame.locator("body").evaluate(() => {
    const content = Math.ceil(document.querySelector("main")!.getBoundingClientRect().bottom + 40);
    return document.documentElement.scrollHeight - Math.max(window.innerHeight, content);
  })).toBe(0);
});

for (const path of ["/", "/new", "/oneshot", "/app"]) {
  test(`${path} never displays an element marked hidden`, async ({ page }) => {
    // A class that sets `display` outranks the browser's own [hidden] rule, so a
    // `hidden` attribute silently stops hiding (the /oneshot placeholder sat next
    // to the QR for months). Layout.astro's global [hidden] rule is the guard.
    await page.goto(path);
    const displayed = await page.evaluate(() =>
      [...document.querySelectorAll("[hidden]")]
        .filter((element) => getComputedStyle(element).display !== "none")
        .map((element) => element.id || element.className));
    expect(displayed).toEqual([]);
  });
}

test("/example renders the sample booth with no dead example.com links", async ({
  page,
}) => {
  await page.goto("/example");

  await expect(page.getByText("Jane's Honey & Wax")).toBeVisible();
  await expect(page.locator('a[href*="example.com"]')).toHaveCount(0);
  // The convert-the-curious link goes to the builder.
  await expect(
    page.getByRole("link", { name: /Build a page like this/i })
  ).toHaveAttribute("href", /\/new$/);
});

test("/ landing shows the hero and CTA navigates to /new", async ({ page }) => {
  await page.goto("/");

  await expect(
    page.getByRole("heading", { name: /Never reprint/i })
  ).toBeVisible();

  await page.getByRole("link", { name: /Build your booth page/i }).click();
  await expect(page).toHaveURL(/\/new$/);
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`landing headline has separated lines at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");

    const heading = page.getByRole("heading", { name: /Never reprint/i });
    const metrics = await heading.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        fontSize: Number.parseFloat(style.fontSize),
        lineHeight: Number.parseFloat(style.lineHeight),
      };
    });

    expect(metrics.lineHeight / metrics.fontSize).toBeCloseTo(1.06, 2);
    expect(metrics.lineHeight).toBeGreaterThan(metrics.fontSize);

    if (viewport.width === 390) {
      const cta = await page.getByRole("link", { name: /Build your booth page/i }).boundingBox();
      expect(cta).not.toBeNull();
      expect(cta!.y + cta!.height).toBeLessThanOrEqual(viewport.height);
    }
  });
}

// Craft batch 4: the builder shows the REAL rendered page (via /api/preview)
// materializing as the vendor types — the strongest ownership trigger at a
// stand demo. srcdoc filling in proves endpoint + debounce + iframe wiring.
test("/new live preview renders the typed name through the real renderer", async ({ page }) => {
  await page.goto("/new");

  await page.locator("#name").fill("Grüße Bakery");
  await expect
    .poll(async () => (await page.locator("#livepreview").getAttribute("srcdoc")) ?? "", { timeout: 5000 })
    .toContain("Grüße Bakery");

  // The example page in the landing hero shows the flagship grouped layout.
  await page.goto("/example");
  await expect(page.locator(".paycard")).toBeVisible();
  await expect(page.locator(".payrow.tap.pay-venmo")).toBeVisible();
});

test("/new restores the rendered booth preview after refresh and checkout cancel", async ({ page }) => {
  let previewRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/preview") previewRequests++;
  });
  await page.goto("/new");
  await expect(page.locator("#phone-preview")).toBeHidden();
  await page.waitForTimeout(500); // refreshPreview() debounces for 400 ms
  expect(previewRequests).toBe(0);
  await page.evaluate(() => {
    sessionStorage.setItem("stallcode_draft", JSON.stringify({
      slug: "restored-preview",
      name: "Restored Preview Booth",
      links: [{ type: "link", title: "Website", url: "https://example.com", handle: "" }],
      plan: "yearly",
      step: 0,
    }));
  });

  for (const query of ["", "?canceled=1"]) {
    await page.goto(`/new${query}`);
    await expect(page.locator("#phone-preview")).toBeVisible();
    await expect.poll(async () =>
      (await page.locator("#livepreview").getAttribute("srcdoc")) ?? ""
    ).toContain("Restored Preview Booth");
  }
});

// Review finding: worker.ts stamped X-Frame-Options: DENY on every HTML
// response, so the landing hero's <iframe src="/example"> rendered an empty
// black phone in production while CI (top-level goto) stayed green.
test("/example is same-origin frameable (the landing hero depends on it)", async ({ page }) => {
  const resp = await page.request.get("/example");
  expect(resp.headers()["x-frame-options"]).toBe("SAMEORIGIN");
  expect(resp.headers()["content-security-policy"] ?? "").not.toContain("frame-ancestors 'none'");
});

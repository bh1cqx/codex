const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");
const { renderedContrast } = require("./theme-contrast.browser.cjs");

const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
async function verify(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 760 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    const host = mockPreferences();
    host.replaceOnDisk({
      ...host.current,
      palette: phone ? "aurora" : "classic",
      colorScheme: phone ? "dark" : "light",
      sessionColors: { [ids[0]]: "rose", [ids[1]]: "blue" },
    });
    const page = await context.newPage();
    await fixture(ids, (req) => host.handle(req))(page);
    await page.goto(`${origin}/#token=test`);
    const face = (i) => page.locator(`#session-entry-${ids[i]} .session-face`);
    const paint = (i) =>
      face(i).evaluate((el) => getComputedStyle(el).backgroundColor);
    await face(0).getByRole("img", { name: "Session color: rose" }).waitFor();
    const normal = await paint(2);
    assert.equal(await paint(0), normal);
    const dialog = page.getByRole("dialog", { name: "Preferences" });
    const preferences = page.getByRole("button", {
      name: "Preferences",
      exact: true,
    });
    const marker = dialog.getByRole("radio", { name: "Marker", exact: true });
    const background = dialog.getByRole("radio", {
      name: "Row background",
      exact: true,
    });
    await preferences.click();
    assert(await marker.isChecked());
    await background.check();
    assert.notEqual(await paint(0), normal);
    assert.notEqual(await paint(0), await paint(1));
    assert.equal(await paint(2), normal);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.waitForFunction(
      () => document.documentElement.dataset.sessionColorStyle === "marker",
    );
    assert.equal(await paint(0), normal);
    assert.deepEqual(host.updates, []);
    await preferences.click();
    await background.check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(host.updates, [{ sessionColorStyle: "background" }]);
    const row = face(1).locator(".session-row");
    await row.click({ modifiers: ["Control"] });
    assert.equal(await row.getAttribute("aria-pressed"), "true");
    assert.notEqual(await paint(1), normal);
    if (!phone) await row.hover();
    await page.keyboard.press("Tab");
    await row.focus();
    const [ring] = await renderedContrast(
      page,
      ['.session-face[data-color="blue"] .session-row:focus-visible'],
      "selected session",
      "outlineColor",
    );
    assert(ring.ratio >= 3, `Focus contrast on a colored row: ${ring.ratio}`);
    const selected = await row.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        fill: style.backgroundColor,
        border: style.boxShadow,
        inset:
          -parseFloat(style.outlineOffset) - parseFloat(style.outlineWidth),
      };
    });
    assert.equal(selected.fill, "rgba(0, 0, 0, 0)");
    assert.notEqual(selected.border, "none");
    assert(
      selected.inset >= 1,
      "Keep the selection border visible outside the focus ring",
    );
    await preferences.click();
    await marker.check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await paint(0), normal);
    assert.deepEqual(host.current.sessionColors, {
      [ids[0]]: "rose",
      [ids[1]]: "blue",
    });
  } finally {
    await context.close();
  }
}

async function verifySystemColors(browser, phone) {
  const colors = ["blue", "teal", "green", "amber", "orange", "rose", "violet"];
  const sessions = colors.map(
    (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`,
  );
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 840 },
    isMobile: phone,
    hasTouch: phone,
    colorScheme: phone ? "dark" : "light",
    forcedColors: "active",
  });
  try {
    const host = mockPreferences();
    host.replaceOnDisk({
      ...host.current,
      sessionColorStyle: phone ? "background" : "marker",
      sessionColors: Object.fromEntries(
        sessions.map((id, i) => [id, colors[i]]),
      ),
    });
    await fixture(sessions, (req) => host.handle(req))(page);
    await page.goto(`${origin}/#token=test`);
    const markers = page.locator(".row-title > .session-color-swatch");
    await markers.last().waitFor();
    // Engines resolve generated attr() content at different stages.
    const labelFits = (node, { pseudo, attribute }) => {
      const text = node.getAttribute(attribute);
      const style = getComputedStyle(node, pseudo);
      if (
        !text ||
        ![JSON.stringify(text), `attr(${attribute})`].includes(style.content)
      )
        return false;
      const sample = document.createElement("span");
      sample.style.cssText =
        "position:absolute;white-space:pre;visibility:hidden";
      sample.style.fontFamily = style.fontFamily;
      sample.style.fontSize = style.fontSize;
      sample.style.fontWeight = style.fontWeight;
      sample.style.textTransform = style.textTransform;
      sample.textContent = text;
      document.body.append(sample);
      const width = sample.getBoundingClientRect().width;
      sample.remove();
      return width > 0 && node.getBoundingClientRect().width >= width - 1;
    };
    const badgeLabel = { pseudo: "::before", attribute: "data-color" };
    for (const color of colors) {
      const marker = markers.and(
        page.locator(`[aria-label="Session color: ${color}"]`),
      );
      assert(await marker.evaluate(labelFits, badgeLabel), color);
    }
    const filter = page.locator("#filter-color");
    const menu = page.getByRole("menu", { name: "Session color filter" });
    for (const label of ["Any color", "Orange"]) {
      await filter.click();
      await menu
        .getByRole("menuitemradio", { name: label, exact: true })
        .click();
      assert.equal(await filter.getAttribute("data-color-label"), label);
      assert(
        await filter.evaluate(labelFits, {
          pseudo: "::after",
          attribute: "data-color-label",
        }),
        label,
      );
    }
    const orange = page.locator(".session-row");
    assert.deepEqual(
      await orange.evaluateAll((rows) => rows.map((r) => r.dataset.threadId)),
      [sessions[4]],
    );
    await orange.click();
    const header = page.locator("#conversation-color");
    await header.waitFor();
    assert(await header.evaluate(labelFits, badgeLabel));
    if (phone) {
      const name = await page.locator("#conversation-title").boundingBox();
      const badge = await header.boundingBox();
      assert(badge.y >= name.y + name.height - 1);
    }
    await page.emulateMedia({ forcedColors: "none" });
    assert.equal(
      await header.evaluate(
        (node) => getComputedStyle(node, "::before").content,
      ),
      "none",
    );
    assert((await header.boundingBox()).width < 20);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true]) {
        await verify(browser, phone);
        await verifySystemColors(browser, phone);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

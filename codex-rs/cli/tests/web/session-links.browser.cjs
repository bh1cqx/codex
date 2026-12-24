const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");
const [parent, other, saved, temp] = [1, 2, 3, 5].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
async function check(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 790 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    await ctx.addInitScript(() => {
      window.copied = [];
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            if (window.denyCopy) throw new Error("Clipboard denied");
            window.copied.push(text);
          },
        },
      });
    });
    const app = backend(),
      page = await ctx.newPage();
    await fixture([parent, other], app.handle)(ctx);
    page.setDefaultTimeout(5000);
    const hit = (el) => (touch ? el.tap() : el.click()),
      entry = (id) => page.locator(`#session-entry-${id}`),
      link = (root) =>
        root.getByRole("menuitem", { name: "Copy session link", exact: true });
    const menu = page.locator("#row-menu"),
      header = page.locator("#thread-actions"),
      headerMenu = page.locator("#thread-actions-menu");
    const latest = () => page.evaluate(() => window.copied.at(-1));
    const mainUrl = `${origin}/?thread=${parent}`,
      sideUrl = `${mainUrl}&side=${saved}`;
    await page.goto(
      `${origin}/?filter=blue&view=invalid&other=private#token=fixture-launch-secret`,
    );
    await entry(parent).waitFor();
    if (touch) await entry(parent).locator(".row-more").tap();
    else await entry(parent).locator(".session-row").press("Shift+F10");
    if (touch) await hit(link(menu));
    else {
      await page.keyboard.press("Home");
      await page.keyboard.press("c");
      if (!(await link(menu).evaluate((el) => el === document.activeElement)))
        await page.keyboard.press("ArrowDown");
      assert(await link(menu).evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Enter");
    }
    await page
      .getByRole("status")
      .filter({ hasText: "Session link copied" })
      .waitFor();
    assert.equal(await latest(), mainUrl);
    assert.equal(await page.locator("#messages .message").count(), 0);
    if (!touch) {
      await entry(other)
        .locator(".session-row")
        .click({ modifiers: ["Control"] });
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".session-row[data-selected]").length === 2,
      );
      await entry(other).locator(".session-row").press("Shift+F10");
      assert(await link(menu).isHidden());
      await page.keyboard.press("Escape");
    }
    await page.goto(mainUrl);
    await page.getByText("Parent reference only", { exact: true }).waitFor();
    await hit(header);
    await hit(link(headerMenu));
    assert.equal(await latest(), mainUrl);
    await hit(page.locator("#side-conversations"));
    const sideRow = page.locator(`#side-chat-list [data-side-id="${saved}"]`);
    await hit(sideRow.locator("..").locator(".side-more"));
    await hit(link(page.locator("#side-row-menu")));
    assert.equal(await latest(), sideUrl);
    await hit(sideRow);
    await page.getByText("Saved side response", { exact: true }).waitFor();
    await hit(header);
    assert.deepEqual(
      await headerMenu
        .getByRole("menuitem")
        .allTextContents()
        .then((x) => x.map((s) => s.trim())),
      [
        "Copy session link",
        "Export conversation",
        "Turn outline",
        "Previous answer",
        "Next answer",
        "Terminal",
        "Background commands",
        "Roll back session…",
      ],
    );
    await hit(headerMenu.getByRole("menuitem", { name: "Turn outline" }));
    const outline = page.getByRole("dialog", { name: "Turn outline" });
    const options = outline.getByRole("listbox").getByRole("option");
    await options.first().waitFor();
    assert.deepEqual(
      await options.locator("strong").allTextContents(),
      ["Saved side prompt"],
    );
    const filter = outline.getByRole("combobox", { name: "Turn outline", exact: true });
    await filter.fill("side prompt");
    await hit(options);
    await outline.waitFor({ state: "hidden" });
    assert.equal(page.url().split("#")[0], sideUrl);
    await hit(header);
    await hit(headerMenu.getByRole("menuitem", { name: "Turn outline" }));
    assert.equal(await filter.inputValue(), "side prompt");
    await page.keyboard.press("Escape");
    await outline.waitFor({ state: "hidden" });
    await hit(header);
    await hit(link(headerMenu));
    assert.equal(await latest(), sideUrl);
    await page.goto(sideUrl);
    await page.getByText("Saved side response", { exact: true }).waitFor();
    await page.evaluate(() => (window.denyCopy = true));
    await hit(header);
    await hit(link(headerMenu));
    const field = page.getByRole("textbox", { name: "Copy this session link" });
    assert.equal(await field.inputValue(), sideUrl);
    assert(
      await field.evaluate(
        (f) =>
          f.readOnly &&
          f.selectionStart === 0 &&
          f.selectionEnd === f.value.length,
      ),
    );
    await page.keyboard.press("Escape");
    await page.goto(`${origin}/?thread=${other}`);
    await page.getByText("Other parent answer", { exact: true }).waitFor();
    await hit(page.locator("#side-conversations"));
    await hit(page.locator("#new-side"));
    await page.waitForFunction(
      (id) => new URL(location.href).searchParams.get("side") === id,
      temp,
    );
    await header.waitFor({ state: "hidden" });
    await hit(page.locator("#side-conversations"));
    assert.equal(await page.locator("#side-chat-list .side-more").count(), 0);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await check(b, touch);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

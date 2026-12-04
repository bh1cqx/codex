const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { open, source } = require("./account-usage.browser.cjs");

async function check(browser, mobile) {
  const host = source(mobile ? null : undefined);
  const { ctx, page } = await open(
    browser,
    mobile ? 320 : 1360,
    "session",
    host,
  );
  try {
    if (!mobile) {
      await page
        .getByRole("button", { name: "Preferences", exact: true })
        .click();
      const prefs = page.getByRole("dialog", {
        name: "Preferences",
        exact: true,
      });
      const headerPrefs = prefs.locator("#header-preferences");
      if (!(await headerPrefs.evaluate((el) => el.open)))
        await headerPrefs.locator("summary").click();
      await prefs
        .getByRole("checkbox", { name: "Desktop: Weekly limit", exact: true })
        .setChecked(false);
      await prefs.getByRole("button", { name: "Save", exact: true }).click();
      await page.locator("#usage-weekly").waitFor({ state: "hidden" });
    }
    const realClipboard =
      !mobile && browser.browserType().name() === "chromium";
    if (realClipboard)
      await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate((useNative) => {
      const clipboard = navigator.clipboard;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (window.denyCopy) throw Error("Denied");
            if (useNative) await clipboard.writeText(text);
            else window.lastCopy = text;
          },
          readText: () => (useNative ? clipboard.readText() : window.lastCopy),
        },
      });
    }, realClipboard);
    const dlg = page.getByRole("dialog", { name: "Session status" });
    const copyField = (label) =>
      dlg.getByRole("button", { name: `Copy ${label}`, exact: true });
    const click = (node) => (mobile ? node.tap() : node.click());
    const lastCopy = () => page.evaluate(() => navigator.clipboard.readText());
    const values = () =>
      dlg
        .locator("dl dt")
        .evaluateAll((nodes) =>
          Object.fromEntries(
            nodes.map((n) => [n.textContent, n.nextElementSibling.textContent]),
          ),
        );
    const report = dlg.getByRole("button", { name: "Copy report" }),
      details = dlg.getByRole("tab", { name: "Details" }),
      overview = dlg.getByRole("tab", { name: "Overview" });
    if (mobile) {
      await page.locator("#message").fill("/status");
      await page.locator("#message").press("Enter");
    } else {
      await page.locator("#session-runtime").focus();
      await page.keyboard.press("Enter");
    }
    await dlg.waitFor();
    assert.equal(await overview.getAttribute("aria-selected"), "true");
    if (mobile) {
      assert.equal(await copyField("Account 5-hour limit").count(), 0);
      assert.equal(await copyField("Account weekly limit").count(), 0);
    } else {
      await copyField("Account 5-hour limit").focus();
      await page.keyboard.press("Enter");
      assert.match(await lastCopy(), /^77% remaining · Resets /);
      host.push({
        limitId: "codex",
        primary: {
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: 1780027200,
        },
      });
      await dlg.getByText(/^0% remaining · Resets /).waitFor();
      assert(
        await copyField("Account 5-hour limit").evaluate(
          (n) => document.activeElement === n,
        ),
      );
      await page.keyboard.press("Enter");
      assert.match(await lastCopy(), /^0% remaining · Resets /);
    }
    const first = await values();
    assert.equal(first["Tokens in context"], "18,000");
    if (!mobile)
      assert.match(first["Account weekly limit"], /^38% remaining · Resets /);
    if (mobile) await click(details);
    else {
      await overview.focus();
      await page.keyboard.press("ArrowRight");
    }
    assert.equal(await details.getAttribute("aria-selected"), "true");
    assert.equal(
      await dlg.getByRole("tabpanel").getAttribute("aria-labelledby"),
      await details.getAttribute("id"),
    );
    const second = await values();
    assert.equal(
      second["Permissions"],
      await page
        .locator("#session-permissions")
        .evaluate((select) => select.selectedOptions[0].textContent),
    );

    assert.equal(second.Approval, "on-request");
    assert.equal(second.Sandbox, "readOnly");
    assert.equal(await copyField("Approval reviewer").count(), 0);
    await click(copyField("Thread ID"));
    assert.equal(await lastCopy(), second["Thread ID"]);
    await click(report);
    const expected = [
      "Session status",
      ...[
        ["Overview", first],
        ["Details", second],
      ].map(([name, rows]) =>
        [name, ...Object.entries(rows).map(([k, v]) => `${k}: ${v}`)].join(
          "\n",
        ),
      ),
    ].join("\n\n");
    assert.equal(await lastCopy(), expected);
    await page.evaluate(() => {
      window.denyCopy = true;
    });
    await click(copyField("Directory"));
    await dlg
      .getByRole("status")
      .getByText(/Could not copy/)
      .waitFor();
    assert.equal(await lastCopy(), expected);
    await page.evaluate(() => {
      window.denyCopy = false;
    });
    await click(copyField("Directory"));
    await dlg.getByRole("status").getByText("Directory copied").waitFor();
    assert.equal(await lastCopy(), second.Directory);
    const geometry = await copyField("Directory").evaluate((n) => {
      const b = n.getBoundingClientRect(),
        d = n.closest("dialog");
      return {
        w: b.width,
        h: b.height,
        overflow: d.scrollWidth - d.clientWidth,
      };
    });
    assert.equal(geometry.overflow, 0);
    if (mobile) assert(geometry.w >= 44 && geometry.h >= 44);
    await page.keyboard.press("Escape");
    await dlg.waitFor({ state: "hidden" });
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await check(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

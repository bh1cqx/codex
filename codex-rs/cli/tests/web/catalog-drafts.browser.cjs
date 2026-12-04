const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const row = (page, id) => page.locator(`.session-row[data-thread-id="${id}"]`);
const text = "Finish the telescope diagram";
const draftCount = (page, count) =>
  page.waitForFunction(
    (n) =>
      document.querySelector('[data-filter="drafts"] .count').textContent ===
      String(n),
    count,
  );

async function check(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 830 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const rpc = [];
  try {
    await fixture(ids.slice(0, 2), (request) => {
      rpc.push(JSON.stringify(request.params));
      return false;
    })(context);
    const page = await context.newPage();
    await page.goto(`${origin}/#token=test`);
    await row(page, ids[0]).waitFor();
    await page.evaluate(
      ({ ids, text }) => {
        sessionStorage.setItem(`codex-draft:${ids[0]}`, text);
        sessionStorage.setItem(`codex-draft:${ids[1]}`, " \n");
        sessionStorage.setItem(`codex-draft:${ids[2]}`, "Unlisted session");
      },
      { ids, text },
    );
    await page.reload();
    await draftCount(page, 1);
    await row(page, ids[0]).getByText("Draft", { exact: true }).waitFor();
    if (mobile) await page.locator("#more-filters").selectOption("drafts");
    else await page.locator('[data-filter="drafts"]').click();
    await row(page, ids[1]).waitFor({ state: "detached" });
    await page.locator("#query").fill("telescope");
    await row(page, ids[0])
      .locator(".snippet mark")
      .getByText("telescope", { exact: true })
      .waitFor();
    assert(await page.locator("#search-all-sessions").isHidden());
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );

    const noMatch = "unmatched draft phrase";
    await page.locator("#query").fill(noMatch);
    await row(page, ids[0]).waitFor({ state: "detached" });
    await page.locator("#query").press("Enter");
    assert(
      !(await page.locator("#navigator").evaluate((dialog) => dialog.open)),
    );

    const separate = await context.newPage();
    await separate.goto(`${origin}/#token=test`);
    await row(separate, ids[0]).waitFor();
    await draftCount(separate, 0);
    assert.equal(await separate.locator(".draft-marker").count(), 0);

    await page.locator("#query").fill("Fixture");
    await row(page, ids[0]).click();
    const composer = page.locator("#message");
    assert.equal(await composer.inputValue(), text);
    const changes = await page.evaluate(async () => {
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      let changes = 0;
      const observer = new MutationObserver(
        (records) => (changes += records.length),
      );
      observer.observe(document.getElementById("filters"), {
        childList: true,
        subtree: true,
      });
      const field = document.getElementById("message");
      field.value += " tomorrow";
      field.dispatchEvent(new Event("input"));
      await frame();
      await frame();
      observer.disconnect();
      return changes;
    });
    assert.equal(
      changes,
      0,
      "Typing outside the search result leaves the catalog in place",
    );
    await composer.fill("Check the fixture diagram");
    await row(page, ids[0])
      .locator(".snippet mark")
      .getByText("fixture", { exact: true })
      .waitFor({ state: "attached" });
    await composer.fill("  ");
    await draftCount(page, 0);
    await page.locator("#image-files").setInputFiles({
      name: "star.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    await draftCount(page, 1);
    await page.locator("#back").click();
    await row(page, ids[0]).getByText("Draft", { exact: true }).waitFor();
    await row(page, ids[0]).click();
    await page.getByRole("button", { name: "Remove star.png" }).click();
    await draftCount(page, 0);
    await page.locator("#back").click();
    await page.locator("#query").fill("");
    await page.getByText("No drafts in this tab.", { exact: true }).waitFor();
    assert(!rpc.some((request) => request?.includes(text)));
    assert(!rpc.some((request) => request?.includes("telescope")));
    assert(!rpc.some((request) => request?.includes(noMatch)));
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await check(browser, false);
    await check(browser, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

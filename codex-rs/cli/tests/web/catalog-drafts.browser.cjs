const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const row = (page, id) => page.locator(`.session-row[data-thread-id="${id}"]`);
const firstLine = "Finish the telescope diagram";
const text = `\n \n${firstLine}\nDouble-check the scale`;
const history = "Yesterday’s image is ready";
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
    await fixture(ids.slice(0, 2), ({ id, method, params, peer }) => {
      rpc.push(JSON.stringify(params));
      if (params?.threadId !== ids[0]) return false;
      let data;
      if (method === "thread/turns/list")
        data = [{ id: "last", status: "completed" }];
      else if (method === "thread/items/list")
        data = [
          {
            turnId: "last",
            item: { type: "agentMessage", id: "reply", text: history },
          },
        ];
      else return false;
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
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
    const preview = row(page, ids[0]).locator(".snippet");
    await preview.getByText(history, { exact: true }).waitFor();
    assert(!(await preview.textContent()).includes(firstLine));
    const selectDrafts = () =>
      mobile
        ? page.locator("#more-filters").selectOption("drafts")
        : page.locator('[data-filter="drafts"]').click();
    await selectDrafts();
    await row(page, ids[1]).waitFor({ state: "detached" });
    await preview.getByText("Unsent", { exact: true }).waitFor();
    assert((await preview.innerText()).includes(firstLine));
    assert(!(await preview.textContent()).includes("Double-check the scale"));
    assert(!(await preview.textContent()).includes(history));
    await page.locator("#query").fill("Yesterday");
    await preview
      .locator("mark")
      .getByText("Yesterday", { exact: true })
      .waitFor();
    await page.locator("#query").fill("telescope");
    await row(page, ids[0])
      .locator(".snippet mark")
      .getByText("telescope", { exact: true })
      .waitFor();
    await page.locator('[data-filter="all"]').click();
    await preview.getByText(history, { exact: true }).waitFor();
    const heading = page.locator("#session-preview-heading");
    if (!mobile) assert.equal(await heading.innerText(), "Last interaction");
    await selectDrafts();
    await preview
      .getByText(history, { exact: true })
      .waitFor({ state: "detached" });
    if (!mobile) assert.equal(await heading.innerText(), "Unsent draft");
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
    assert(!rpc.some((request) => request?.includes(firstLine)));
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

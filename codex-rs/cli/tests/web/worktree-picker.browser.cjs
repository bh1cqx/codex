const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");

async function verify(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1100, height: 680 },
    hasTouch: phone,
    isMobile: phone,
  });
  const id = "00000000-0000-4000-8000-000000000001";
  const east = "/projects/east/weekly export";
  const west = "/projects/west/weekly export";
  let worktrees = [
    ...Array.from({ length: 254 }, (_, i) => ({
      branch: `feature/topic-${i}`,
      path: `/projects/worktrees/topic-${i}`,
    })),
    { branch: "report/ledger", path: east },
    { branch: "report/ledger-fix", path: west },
    { branch: null, path: "/projects/older/weekly export" },
  ];
  const reads = [];
  let lists = 0;
  try {
    await fixture([id], ({ peer, id: request, method, params }) => {
      const reply = (result) =>
        peer.send(JSON.stringify({ id: request, result }));
      if (method === "web/worktree/list") {
        lists++;
        reply({ worktrees });
      } else if (method === "web/worktree/diff") {
        reads.push(params);
        reply({
          root: params.path,
          branch: "report/ledger-fix",
          baseLabel: "Merge base with main",
          baseOid: "a".repeat(40),
          headOid: "b".repeat(40),
          diff: "",
          warnings: [],
        });
      } else return false;
      return true;
    })(context);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const picker = page.getByRole("dialog", { name: "Choose diff source" });
    const query = picker.getByRole("combobox");
    const diff = page.locator("#diff-panel[open]");
    const params = () => new URL(page.url()).searchParams;
    const trigger = page.getByRole("button", { name: /^Choose diff source/ });
    const show = async () => {
      await openDiffControl(page, "options");
      if (phone) await trigger.tap();
      else await trigger.click();
      await picker.waitFor();
    };
    const fill = async (term) => query.fill(term);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await page.locator("#show-diff").click();
    await show();
    assert.equal(await picker.getByRole("option").count(), 258);
    const callsAtOpen = lists;
    await fill("ledger");
    assert.equal(await picker.getByRole("option").count(), 2);
    const activeSource = await query.getAttribute("aria-activedescendant");
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      await query.dispatchEvent("keydown", { key, keyCode: 229 });
      assert(
        await picker.isVisible(),
        `Composing ${key} keeps the picker open`,
      );
      assert.equal(
        await query.getAttribute("aria-activedescendant"),
        activeSource,
      );
      assert.equal(reads.length, 0);
    }
    await fill("weekly EXPoRT");
    assert.equal(await picker.getByRole("option").count(), 3);
    const box = await picker.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= page.viewportSize().width);
    await fill("unknown checkout");
    await picker.getByText("No matching branches or paths.").waitFor();
    await query.press("Enter");
    assert(await picker.isVisible());
    assert.equal(params().get("worktree"), null);
    assert.equal(reads.length, 0);
    await fill("ledger");
    if (phone) await picker.getByRole("option").filter({ hasText: west }).tap();
    else {
      await query.press("ArrowDown");
      await query.press("Enter");
    }
    await diff.getByText("No changes in this Git comparison.").waitFor();
    assert.equal(params().get("worktree"), west);
    assert.deepEqual(
      reads.map((r) => r.path),
      [west],
    );
    assert.equal(lists, callsAtOpen);
    await openDiffControl(page, "options");
    await page.locator("#diff-compare").selectOption("working");
    await show();
    assert(
      (await picker.locator('[aria-current="true"]').textContent()).includes(
        west,
      ),
    );
    await fill("west ledger");
    assert.equal(await picker.getByRole("option").count(), 1);
    await query.press("Enter");
    assert.equal(params().get("compare"), "working");
    await show();
    await fill("east");
    await query.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert(await diff.isVisible());
    assert(
      await trigger.evaluate((button) => document.activeElement === button),
    );
    assert.equal(params().get("worktree"), west);
    assert.equal(reads.length, 2);

    worktrees = [
      ...worktrees,
      { branch: "release/tomorrow", path: "/new/tomorrow" },
    ];
    await openDiffControl(page, "options");
    await page.locator("#diff-git-refresh").click();
    await show();
    await fill("tomorrow");
    const added = picker.getByRole("option", { name: /release\/tomorrow/ });
    await added.waitFor();
    await fill("session");
    await picker.getByRole("option", { name: "Session changes" }).click();
    assert.equal(params().get("worktree"), null);
    assert(await diff.isVisible());
    await page.goBack();
    await diff.waitFor({ state: "hidden" });
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true]) await verify(browser, phone);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

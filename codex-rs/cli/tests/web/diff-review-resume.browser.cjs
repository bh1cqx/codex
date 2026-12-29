const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [session, other] = [1, 2].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const key = "codex-web-viewed-diffs";
const files = Array.from({ length: 24 }, (_, i) => `lib/part-${i}.js`);
const patch = (name, value) =>
  `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-before\n+${value}\n`;
const check = (p, name) =>
  p.getByRole("checkbox", { name: `Mark ${name} as viewed`, exact: true });
const waitMarks = (p, n) =>
  p.waitForFunction(
    (n) =>
      document.getElementById("diff-review-progress")?.textContent ===
      `${n}/24 viewed`,
    n,
    { timeout: 6000 },
  );

async function verify(browser, phone) {
  const ctx = await browser.newContext({
    viewport: { width: phone ? 390 : 1200, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  let owner = "a".repeat(64),
    value = "original",
    missing = false,
    holdOwner;
  const route = `${origin}/?thread=${session}&diff=`;
  const click = (node) => (phone ? node.tap() : node.click());
  try {
    await fixture([session, other], ({ peer, method, id, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/catalogViews/owner") {
        const send = () => reply({ owner, accountPrincipal: !phone });
        if (holdOwner) {
          holdOwner(send);
          holdOwner = null;
        } else send();
      } else if (method === "thread/resume" || method === "thread/read") {
        reply({
          thread: {
            id: params.threadId,
            name: "Review",
            cwd: "/fixture",
            historyMode: "paginated",
          },
          initialTurnsPage: {
            data: [
              {
                id: "review",
                status: "completed",
                items: [],
                diff: files
                  .filter((f) => !missing || f !== files[2])
                  .map((f) =>
                    f === files.at(-1)
                      ? `diff --git a/${f} b/${f}\nBinary files a/${f} and b/${f} differ\n`
                      : patch(f, f === files[0] ? value : "stable"),
                  )
                  .join(""),
              },
            ],
            nextCursor: null,
          },
        });
      } else return false;
      return true;
    })(ctx);
    await page.goto(route + "#token=fixture");
    await waitMarks(page, 0);
    for (const f of files.slice(0, 17)) await click(check(page, f));
    await page.reload();
    await waitMarks(page, 17);
    const saved = await page.evaluate(
      (key) => sessionStorage.getItem(key),
      key,
    );
    assert(
      !saved.includes("part-") &&
        !saved.includes("original") &&
        !saved.includes(session),
    );

    await click(page.locator("#diff-close"));
    await click(page.locator("#back"));
    for (const [id, n] of [
      [other, 0],
      [session, 17],
    ]) {
      await click(page.locator(`.session-row[data-thread-id="${id}"]`));
      await click(page.locator("#show-diff"));
      await waitMarks(page, n);
      if (id === other) {
        await click(page.locator("#diff-close"));
        await click(page.locator("#back"));
      }
    }

    const held = new Promise((resolve) => {
      holdOwner = resolve;
    });
    value = "changed";
    await page.reload();
    await waitMarks(page, 0);
    const reply = await held;
    await click(check(page, files[1]));
    await click(check(page, files[1]));
    await page.locator("#diff-details").press("Control+f");
    await page.getByRole("combobox", { name: "Files to search" }).selectOption("remaining");
    const query = page.getByRole("textbox", { name: "Find in changes" });
    await query.fill("stable");
    await page.getByText("1 of 22 in loaded changes", { exact: true }).waitFor();
    reply();
    await waitMarks(page, 15);
    await page.getByText("1 of 7 in loaded changes", { exact: true }).waitFor();
    await query.press("Escape");
    assert(!(await check(page, files[0]).isChecked()));
    assert(!(await check(page, files[1]).isChecked()));

    await click(check(page, files.at(-1)));
    await waitMarks(page, 16);
    missing = true;
    await page.reload();
    await page.waitForFunction(
      () =>
        document.getElementById("diff-review-progress")?.textContent ===
        "14/23 viewed",
    );
    missing = false;
    await page.reload();
    await waitMarks(page, 14);
    assert(!(await check(page, files[2]).isChecked()));
    assert(!(await check(page, files.at(-1)).isChecked()));

    const fresh = await ctx.newPage();
    await fresh.addInitScript(
      ({ key, saved }) => sessionStorage.setItem(key, saved),
      { key, saved },
    );
    await fresh.goto(route + "#token=fixture");
    await waitMarks(fresh, 0);
    assert.equal(
      await fresh.evaluate((key) => sessionStorage.getItem(key), key),
      null,
    );
    await fresh.close();

    owner = "b".repeat(64);
    await page.reload();
    await waitMarks(page, 0);
    await page.waitForFunction(
      (key) => sessionStorage.getItem(key) === null,
      key,
    );
  } finally {
    await ctx.close();
  }
}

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

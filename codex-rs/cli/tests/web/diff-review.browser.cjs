const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001",
  largeId = "00000000-0000-4000-8000-000000000002";
const source = "src/cache.js",
  config = "config/settings.conf",
  image = "assets/badge.bin";
const original =
  [
    "@@ -4,25 +5,26 @@ function resolve(key)",
    " function resolve(key) {",
    "-  return readCache(key);",
    "-const retries = 10;",
    "+  return readIndex(key);",
    "+const retries = 25;",
    "+const retriesEnabled = true;",
    ...Array.from({ length: 22 }, (_, i) => ` context ${i + 1}`),
    "@@ -80 +90 @@ function reset()",
    "-  resetCache();",
    "+  resetIndex();",
  ].join("\n") + "\n";
const settings = "@@ -2 +2 @@\n-cache=offline\n+cache=online\n";
const binary = `diff --git a/${image} b/${image}\nBinary files a/${image} and b/${image} differ\n`;
const excessive = "@@ -1,4001 +1,4001 @@\n" + " context line\n".repeat(4001);
const longLine = "x".repeat(4800),
  wide = `@@ -2 +2 @@\n-${longLine}old\n+${longLine}new\n`;
const file = (path, diff) => ({ path, diff, kind: { type: "update" } });
const turn = (id, changes) => ({
  id,
  status: "completed",
  items: [
    { type: "fileChange", status: "completed", id: id + "-file", changes },
  ],
});
function mock() {
  const store = mockPreferences(),
    peers = new Set(),
    writes = [];
  const main = turn("patch", [file(source, original), file(config, settings)]);
  main.diff = binary;
  const large = turn("large", [
    file("generated/all.txt", excessive),
    file("src/long-line.js", wide),
  ]);
  return {
    store,
    writes,
    setup: fixture([id, largeId], ({ id: n, method, peer, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      if (store.handle({ id: n, method, peer, params })) return true;
      if (method === "thread/resume") {
        const session = params.threadId;
        peer.send(
          JSON.stringify({
            id: n,
            result: {
              thread: {
                id: session,
                name: "Review cache changes",
                cwd: "/workspace/sample",
                canAcceptDirectInput: true,
                status: { type: "idle" },
              },
              initialTurnsPage: {
                data: [session === id ? main : large],
                nextCursor: null,
              },
            },
          }),
        );
        return true;
      }
      if (
        [
          "turn/start",
          "turn/steer",
          "thread/readState/update",
          "thread/settings/update",
          "thread/name/set",
          "thread/section/move",
        ].includes(method)
      )
        writes.push(method);
      return false;
    }),
    update(patch, session = id) {
      const latest = session === id ? main : large;
      const path = session === id ? source : "src/long-line.js";
      latest.diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}${session === id ? binary : ""}`;
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "turn/diff/updated",
            params: { threadId: session, turnId: latest.id, diff: latest.diff },
          }),
        );
    },
  };
}
const panel = (p) =>
  p.getByRole("dialog", { name: "Session diff", exact: true });
const nav = (p, path) =>
  p
    .getByRole("navigation", { name: "Changed files" })
    .getByRole("button", { name: path, exact: true });
const group = (p, path) =>
  p
    .locator("#diff-changes .diff-file")
    .filter({ has: p.getByRole("button", { name: path, exact: true }) });
const viewed = (p, path) =>
  group(p, path).getByRole("checkbox", {
    name: `Mark ${path} as viewed`,
    exact: true,
  });
const patch = (p, path) => group(p, path).locator("pre.diff-patch");
const format = (p) =>
  p.getByRole("combobox", { name: "Diff layout", exact: true });
const wrap = (p) => p.getByRole("button", { name: "Wrap lines", exact: true });
const filter = (p) =>
  p.getByRole("searchbox", { name: "Filter changed files", exact: true });
async function visiblePatchHeight(node) {
  return node.evaluate((n) => {
    const a = n.getBoundingClientRect(),
      b = document.getElementById("diff-details").getBoundingClientRect();
    return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  });
}
async function layout(p, path, mode) {
  await group(p, path)
    .locator(`pre.diff-patch[data-layout="${mode}"]`)
    .waitFor();
}
async function range(p, left, right = left) {
  const target = p.locator(left).first();
  await target.scrollIntoViewIfNeeded();
  await p.evaluate(
    ([left, right]) => {
      const start = document.querySelector(left),
        finish = document.querySelector(right);
      const r = new Range();
      r.setStart(start, 0);
      r.setEnd(finish, finish.childNodes.length);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    },
    [left, right],
  );
}
async function copy(p, expected, mode) {
  if (mode === "markdown") {
    const point = await p.evaluate(() => {
      const rc = [...getSelection().getRangeAt(0).getClientRects()].find(
        (r) =>
          r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight,
      );
      return [
        Math.max(0, rc.left) + Math.min(5, rc.width / 2),
        rc.top + rc.height / 2,
      ];
    });
    await p.mouse.click(...point, { button: "right" });
    await p
      .getByRole("menuitem", { name: "Copy Markdown", exact: true })
      .click();
  } else await p.keyboard.press("Control+c");
  await p.waitForFunction(
    async (text) => (await navigator.clipboard.readText()) === text,
    expected,
    { timeout: 3000 },
  );
}
async function review(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: mobile ? 750 : 880 },
    hasTouch: mobile,
    isMobile: mobile,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    if (mobile)
      await ctx.addInitScript(() => {
        Object.defineProperty(Element.prototype, "moveBefore", {
          value: undefined,
          configurable: true,
        });
      });
    const p = await ctx.newPage(),
      host = mock();
    await host.setup(ctx);
    await p.goto(`${origin}/?thread=${id}#token=test`);
    const draft = p.locator("#message");
    await draft.fill("Keep this unsent draft");
    await p.locator("#show-diff").click();
    await panel(p).waitFor();
    await layout(p, source, mobile ? "unified" : "split");
    const block = patch(p, source);
    const actual = (n) => block.locator(n);
    const chooseFile = async (name) => {
      await openDiffControl(p, "files");
      await nav(p, name).click();
    };
    await openDiffControl(p, "options");
    assert.equal(await format(p).inputValue(), "auto");
    assert.equal(await wrap(p).getAttribute("aria-pressed"), String(mobile));
    const fileToggle = group(p, source).getByRole("button", {
      name: source,
      exact: true,
    });
    assert.equal(await fileToggle.getAttribute("aria-expanded"), "true");
    await openDiffControl(p, "files");
    assert.match(await nav(p, source).innerText(), /\+\s*4\b/);
    assert.match(await nav(p, source).innerText(), /[−-]\s*3\b/);
    assert.match(
      await p.locator("#diff-review-progress").textContent(),
      /^0\/3\b/,
    );
    assert(!/[+−-]\s*0\b/.test(await nav(p, image).innerText()));
    await layout(p, image, "raw");
    assert((await patch(p, image).textContent()).includes("Binary files"));
    if (!mobile) {
      await range(p, '#diff-changes pre.diff-patch[data-layout="raw"]');
      await copy(p, binary);
    }
    assert.equal(await actual(".diff-hunk-start").count(), 2);
    if (mobile) {
      assert.equal(await block.textContent(), original);
    } else {
      await p.setViewportSize({ width: 899, height: 780 });
      await layout(p, source, "unified");
      assert.equal(await block.textContent(), original);
      await p.setViewportSize({ width: 900, height: 780 });
      await layout(p, source, "split");
      await p.setViewportSize({ width: 1360, height: 880 });
    }
    await openDiffControl(p, "options");
    await format(p).selectOption("split");
    await layout(p, source, "split");
    assert.equal(
      await actual('[data-old-line="5"].removed').textContent(),
      "-  return readCache(key);\n",
    );
    assert.equal(
      await actual('[data-new-line="6"].added').textContent(),
      "+  return readIndex(key);\n",
    );
    assert.equal(
      await actual('[data-old-line="5"] .diff-inline-change').textContent(),
      "Cache",
    );
    assert.equal(
      await actual('[data-new-line="6"] .diff-inline-change').textContent(),
      "Index",
    );
    assert.equal(
      await actual('[data-old-line="4"][data-new-line="5"]').textContent(),
      " function resolve(key) {\n",
    );
    assert.equal(
      await actual('[data-new-line="8"].added').getAttribute("data-old-line"),
      null,
    );
    const old = await actual(".diff-old").first().boundingBox(),
      next = await actual(".diff-new").first().boundingBox();
    assert(Math.abs(old.y - next.y) < 2 && next.x >= old.x + old.width - 1);
    if (!mobile) {
      await chooseFile(source);
      await layout(p, source, "split");
      const code = "#diff-changes .diff-patch ",
        left = code + '[data-old-line="5"] .diff-line-text',
        right = code + '[data-new-line="7"] .diff-line-text';
      await range(p, left);
      await copy(p, "-  return readCache(key);\n");
      await range(p, right);
      await copy(p, "```diff\n+const retries = 25;\n```", "markdown");
      await range(p, left, right);
      await copy(
        p,
        "-  return readCache(key);\n+  return readIndex(key);\n-const retries = 10;\n+const retries = 25;\n",
      );
      await p.locator("#diff-all").click();
    }
    await chooseFile(source);
    await layout(p, source, "split");
    const savedRoute = p.url();
    await openDiffControl(p, "files");
    await filter(p).fill("settings");
    await nav(p, config).waitFor();
    await nav(p, source).waitFor({ state: "hidden" });
    assert.equal(p.url(), savedRoute);
    assert(await block.isVisible());
    await p.keyboard.press("n");
    assert.equal(await filter(p).inputValue(), "settingsn");
    await filter(p).fill("");
    await nav(p, source).waitFor();
    if (mobile) await p.locator("#diff-files-toggle").click();
    const nextH = p.getByRole("button", { name: "Next hunk", exact: true }),
      prevH = p.getByRole("button", { name: "Previous hunk", exact: true });
    await block.focus();
    await p.keyboard.press("n");
    await p.waitForFunction(() =>
      document.activeElement?.classList.contains("diff-hunk-start"),
    );
    await nextH.click();
    await p.waitForFunction(() =>
      document.activeElement?.textContent.includes("@@ -80"),
    );
    await prevH.click();
    await p.waitForFunction(() =>
      document.activeElement?.textContent.includes("@@ -4,25"),
    );
    await viewed(p, source).check();
    await block.waitFor({ state: "hidden" });
    assert.equal(await fileToggle.getAttribute("aria-expanded"), "false");
    assert.match(
      await p.locator("#diff-review-progress").textContent(),
      /^1\/3\b/,
    );
    await p.locator("#diff-close").click();
    await p.locator("#show-diff").click();
    await viewed(p, source).waitFor();
    assert(await viewed(p, source).isChecked());
    assert(!(await block.isVisible()));
    const before = host.store.updates.length;
    await chooseFile(config);
    await chooseFile(source);
    await layout(p, source, "split");
    assert(await viewed(p, source).isChecked());
    assert.equal(host.store.updates.length, before);
    await fileToggle.click();
    await block.waitFor({ state: "hidden" });
    host.update(original.replace("readIndex(key)", "readStore(key)"));
    await p.waitForFunction(
      (path) =>
        !document.querySelector(`input[aria-label="Mark ${path} as viewed"]`)
          .checked,
      source,
    );
    await chooseFile(config);
    await chooseFile(source);
    await layout(p, source, "split");
    await viewed(p, source).check();
    await block.waitFor({ state: "hidden" });
    host.update(original.replace("readIndex(key)", "readTree(key)"));
    await layout(p, source, "split");
    assert(!(await viewed(p, source).isChecked()));
    await openDiffControl(p, "options");
    const writesBeforeWrap = host.store.updates.length;
    await wrap(p).click();
    assert.equal(await wrap(p).getAttribute("aria-pressed"), String(!mobile));
    assert.equal(host.store.updates.length, writesBeforeWrap);
    await openDiffControl(p, "options");
    await format(p).selectOption("unified");
    await layout(p, source, "unified");
    assert((await block.textContent()).includes("readTree(key)"));
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    await p.locator("#diff-close").click();
    assert.equal(await draft.inputValue(), "Keep this unsent draft");
    assert.equal(new URL(p.url()).searchParams.get("thread"), id);
    host.store.failUpdate = true;
    await p.locator("#show-diff").click();
    await layout(p, source, "unified");
    await openDiffControl(p, "options");
    assert.equal(await wrap(p).getAttribute("aria-pressed"), String(mobile));
    await format(p).selectOption("split");
    await p.locator("#diff-display-error").waitFor();
    assert.equal(await format(p).inputValue(), "unified");
    await layout(p, source, "unified");
    host.store.failUpdate = false;
    await p.locator("#diff-close").click();
    assert.equal(await draft.inputValue(), "Keep this unsent draft");
    await p.goto(`${origin}/?thread=${largeId}&diff=#token=test`);
    await layout(p, "generated/all.txt", "raw");
    assert.equal(await patch(p, "generated/all.txt").textContent(), excessive);
    await layout(p, "src/long-line.js", "unified");
    const long = patch(p, "src/long-line.js");
    assert.equal(await long.locator(".diff-inline-change").count(), 0);
    assert.equal(await long.textContent(), wide);
    await openDiffControl(p, "options");
    assert.equal(await wrap(p).getAttribute("aria-pressed"), String(mobile));
    if (!mobile) await wrap(p).click();
    assert(await long.evaluate((n) => n.scrollWidth <= n.clientWidth + 2));
    await wrap(p).click();
    await openDiffControl(p, "options");
    await format(p).selectOption("split");
    await layout(p, "src/long-line.js", "split");
    await long.focus();
    await long.evaluate((n) => n.scrollIntoView({ block: "center" }));
    const beforeHeight = await visiblePatchHeight(long);
    assert(beforeHeight > 0);
    const scroll = await long.evaluate((n) => {
      n.scrollLeft = n.scrollWidth / 2;
      const grid = n.firstElementChild,
        style = getComputedStyle(grid),
        a = getComputedStyle(grid, "::before"),
        b = getComputedStyle(grid, "::after");
      const tracks = style.gridTemplateColumns.split(" ").map(parseFloat),
        x = grid.getBoundingClientRect().x;
      return {
        dx: n.scrollLeft,
        headers: [a.content, b.content],
        columns: [a.gridColumnStart, b.gridColumnStart],
        oldGap: grid.querySelector(".diff-old").getBoundingClientRect().x - x,
        newGap:
          grid.querySelector(".diff-new").getBoundingClientRect().x -
          x -
          tracks[0],
      };
    });
    assert(scroll.dx > 0);
    assert.deepEqual(scroll.headers, ['"Before"', '"After"']);
    assert.deepEqual(scroll.columns, ["1", "2"]);
    assert(Math.abs(scroll.oldGap) < 1 && Math.abs(scroll.newGap) < 1);
    host.update(wide.replace("old\n", "was\n"), largeId);
    await p.waitForFunction(() =>
      document
        .querySelector('.diff-patch[data-layout="split"] .removed')
        ?.textContent.includes("was"),
    );
    const after = await long.evaluate((n) => ({
      focused: document.activeElement === n,
      scroll: n.scrollLeft,
      width: n.scrollWidth,
    }));
    assert(
      after.focused && Math.abs(after.scroll - scroll.dx) < 2,
      JSON.stringify({ viewport: p.viewportSize(), before: scroll.dx, after }),
    );
    const afterHeight = await visiblePatchHeight(long);
    assert(
      afterHeight > 0,
      JSON.stringify({ viewport: p.viewportSize(), beforeHeight, afterHeight }),
    );
    assert.deepEqual(host.writes, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await review(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

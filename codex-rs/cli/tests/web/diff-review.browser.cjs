const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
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
function mock(
  changes = [file(source, original), file(config, settings)],
  diff = binary,
) {
  const store = mockPreferences(),
    peers = new Set(),
    writes = [];
  const main = turn("patch", changes);
  main.diff = diff;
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
    replaceFiles(changes, diff) {
      for (const peer of peers) {
        peer.send(
          JSON.stringify({
            method: "item/fileChange/patchUpdated",
            params: {
              threadId: id,
              turnId: main.id,
              itemId: main.items[0].id,
              changes,
            },
          }),
        );
        peer.send(
          JSON.stringify({
            method: "turn/diff/updated",
            params: { threadId: id, turnId: main.id, diff },
          }),
        );
      }
    },
    completeFileChange(itemId, changes) {
      const item = { id: itemId, type: "fileChange", status: "completed", changes };
      for (const peer of peers)
        peer.send(JSON.stringify({
          method: "item/completed",
          params: { threadId: id, turnId: main.id, item },
        }));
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
    await block.evaluate((el) => {
      document.getElementById("diff-details").scrollTop = 0;
      el.focus({ preventScroll: true });
    });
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
async function reviewQueue(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: mobile ? 750 : 880 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const host = mock();
    await host.setup(ctx);
    const p = await ctx.newPage();
    const url = new URL(origin);
    url.search = new URLSearchParams({
      thread: id,
      diff: "",
      ...(mobile ? { view: "diff", scope: "turn", turn: "patch" } : {}),
    });
    url.hash = "token=test";
    await p.goto(url.href);
    const remaining = p.locator("#diff-remaining-files"),
      seen = p.locator("#diff-viewed-files");
    const paths = (list) =>
      list
        .locator("button:visible")
        .evaluateAll((nodes) => nodes.map((n) => n.dataset.path));
    const choose = async (path) => {
      await openDiffControl(p, "files");
      await nav(p, path).click();
    };
    const act = async (button) => {
      if (mobile) await button.tap();
      else {
        await button.focus();
        await button.press("Enter");
      }
    };
    const advance = (path) => group(p, path).locator(".diff-review-next");
    const menu = p.locator("#diff-files-toggle");
    async function hidePicker() {
      if (mobile && (await menu.getAttribute("aria-expanded")) === "true")
        await menu.tap();
    }
    await panel(p).waitFor();
    await openDiffControl(p, "files");
    await nav(p, source).waitFor();
    const originalOrder = await paths(remaining);
    assert.deepEqual([...originalOrder].sort(), [source, config, image].sort());
    assert(!(await seen.isVisible()));
    assert.equal(
      await nav(p, source).locator(".diff-basename").textContent(),
      "cache.js",
    );
    assert.equal(
      await nav(p, source).locator(".diff-directory").textContent(),
      "src/",
    );
    await hidePicker();
    await viewed(p, image).check();
    const toggles = panel(p).locator(".diff-file-toggle");
    const expanded = () =>
      toggles.and(p.locator('[aria-expanded="true"]')).count();
    assert.equal(await expanded(), 2);
    const individualClicks = await toggles.first().evaluateHandle((toggle) => {
      const clicks = [];
      toggle.closest("#diff-changes").addEventListener("click", (e) => {
        if (e.target.closest(".diff-file-toggle")) clicks.push(e.target);
      });
      return clicks;
    });
    const collapse = panel(p).getByRole("button", {
      name: "Collapse all files",
      exact: true,
    });
    const expand = panel(p).getByRole("button", {
      name: "Expand all files",
      exact: true,
    });
    await openDiffControl(p, "options");
    assert(
      await collapse.isVisible(),
      "A multi-file overview should offer Collapse all files",
    );
    await act(collapse);
    assert.equal(await expanded(), 0);
    assert(
      await (mobile ? p.locator("#diff-options-toggle") : expand).evaluate(
        (button) => button === document.activeElement,
      ),
    );
    await openDiffControl(p, "options");
    await act(expand);
    assert.equal(await expanded(), 3);
    assert.equal(await individualClicks.evaluate((clicks) => clicks.length), 0);
    assert(await viewed(p, image).isChecked());
    assert.equal(
      await p.locator("#diff-review-progress").innerText(),
      "1/3 viewed",
    );
    await viewed(p, image).uncheck();
    await openDiffControl(p, "options");
    await collapse.focus();
    host.replaceFiles([file(config, settings)], "");
    await p.waitForFunction(
      () =>
        document.querySelectorAll("#diff-changes .diff-file-toggle").length ===
        1,
    );
    const nextFocus = mobile
      ? p.locator("#diff-options-toggle")
      : toggles.first();
    await nextFocus.and(p.locator(":focus")).waitFor();
    host.replaceFiles([file(source, original), file(config, settings)], binary);
    await group(p, image).waitFor();
    await openDiffControl(p, "files");
    await nav(p, originalOrder[0]).click();
    await openDiffControl(p, "options");
    assert((await collapse.isHidden()) && (await expand.isHidden()));
    if (mobile) await p.locator("#diff-options-toggle").tap();
    await act(advance(originalOrder[0]));
    await group(p, originalOrder[1]).waitFor();
    assert.equal(new URL(p.url()).searchParams.get("diff"), originalOrder[1]);
    if (mobile) {
      assert.equal(new URL(p.url()).searchParams.get("scope"), "turn");
      assert.equal(new URL(p.url()).searchParams.get("view"), "diff");
    }
    assert(
      await group(p, originalOrder[1])
        .locator(".diff-file-toggle")
        .evaluate((el) => el === document.activeElement),
    );
    await openDiffControl(p, "files");
    assert.deepEqual(await paths(remaining), originalOrder.slice(1));
    assert.deepEqual(await paths(seen), [originalOrder[0]]);
    await filter(p).fill(originalOrder[1]);
    assert.deepEqual(await paths(remaining), [originalOrder[1]]);
    await hidePicker();
    assert.equal(await advance(originalOrder[1]).textContent(), "Mark viewed");
    await act(advance(originalOrder[1]));
    await openDiffControl(p, "files");
    await p.getByText("All matching files viewed.", { exact: true }).waitFor();
    assert.equal(await p.locator("#diff-review-done").isVisible(), false);
    await filter(p).fill("does-not-match");
    await p.getByText("No matching files", { exact: true }).waitFor();
    await filter(p).fill("");
    assert.deepEqual(await paths(remaining), originalOrder.slice(2));
    await nav(p, originalOrder[2]).click();
    await act(advance(originalOrder[2]));
    await p
      .getByRole("status")
      .getByText("All files viewed.", { exact: true })
      .waitFor();
    await openDiffControl(p, "files");
    assert(!(await remaining.isVisible()));
    assert.deepEqual(await paths(seen), originalOrder);
    if (mobile) {
      await p.locator("#diff-all").click();
      await openDiffControl(p, "files");
      assert.deepEqual(await paths(remaining), originalOrder);
      assert(!(await seen.isVisible()));
      return;
    }
    host.update(original.replace("readIndex(key)", "readRevision(key)"));
    await remaining
      .getByRole("button", { name: source, exact: true })
      .waitFor();
    assert(!(await p.locator("#diff-review-done").isVisible()));
    await choose(image);
    assert.equal(await advance(image).textContent(), "Next unviewed file");
    await act(advance(image));
    await group(p, source)
      .locator(".diff-patch")
      .getByText("readRevision", { exact: false })
      .first()
      .waitFor();
    assert(!(await viewed(p, source).isChecked()));
    assert(!(await p.locator("#diff-review-done").isVisible()));
    assert.deepEqual(host.store.updates, []);
    assert.deepEqual(host.writes, []);
  } finally {
    await ctx.close();
  }
}
async function loadedFiles(browser) {
  const ctx = await browser.newContext();
  try {
    let older;
    const recent = turn("recent", [file(source, original)]);
    const previous = turn("previous", [
      file(source, settings),
      file(config, settings),
    ]);
    await fixture([id], ({ peer, id: request, method, params }) => {
      const respond = (result) =>
        peer.send(JSON.stringify({ id: request, result }));
      if (method === "thread/resume")
        respond({
          thread: { id, cwd: "/workspace/sample" },
          initialTurnsPage: { data: [recent], nextCursor: "earlier" },
        });
      else if (method === "thread/turns/list" && params.cursor === "earlier")
        older = () => respond({ data: [previous], nextCursor: null });
      else return false;
      return true;
    })(ctx);
    const p = await ctx.newPage();
    await p.goto(`${origin}/?thread=${id}&diff=#token=test`);
    await panel(p).waitFor();
    await group(p, source)
      .getByRole("button", { name: "Mark viewed", exact: true })
      .click();
    await p
      .getByText("All loaded files viewed. Earlier changes may add files.", {
        exact: true,
      })
      .waitFor();
    await p.getByRole("button", { name: "Copy loaded paths", exact: true }).waitFor();
    older();
    await p
      .locator("#diff-remaining-files")
      .getByRole("button", { name: config, exact: true })
      .waitFor();
    await p.locator("#diff-review-done").waitFor({ state: "hidden" });
    await p.getByRole("button", { name: "Copy paths", exact: true }).waitFor();
    assert(
      !(await viewed(p, source).isChecked()),
      "An older, previously unseen patch must be reviewed too",
    );
    await group(p, source)
      .getByRole("button", { name: "Mark viewed & next", exact: true })
      .click();
    await nav(p, config).waitFor();
    await group(p, source).waitFor({ state: "hidden" });
    assert.equal(new URL(p.url()).searchParams.get("diff"), config);
  } finally {
    await ctx.close();
  }
}
async function reviewHunkNavigation(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: mobile ? 720 : 860 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const host = mock();
    await host.setup(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await page.locator("#show-diff").click();
    const pane = page.locator("#diff-details");
    const markers = patch(page, source).locator(".diff-hunk-start");
    const hunks = Array.from({ length: 6 }, (_, i) => {
      const line = 100 + 70 * i;
      return [
        `@@ -${line},55 +${line},55 @@ block ${i + 1}`,
        "-old",
        "+new",
        ...Array(54).fill(" unchanged"),
      ].join("\n");
    });
    host.replaceFiles([file(source, hunks.join("\n") + "\n")], "");
    await markers.nth(5).waitFor({ state: "attached" });
    async function placeUnderHeader(index) {
      const covered = await markers.nth(index).evaluate((marker) => {
        const pane = document.getElementById("diff-details");
        const bounds = pane.getBoundingClientRect();
        const header = marker.closest(".diff-file").firstElementChild;
        const inset = parseFloat(getComputedStyle(pane).paddingTop);
        pane.scrollTop +=
          marker.getBoundingClientRect().top -
          bounds.top -
          inset -
          header.offsetHeight / 3;
        const hit = document.elementFromPoint(
          bounds.left + bounds.width / 2,
          marker.getBoundingClientRect().top + 1,
        );
        return header.contains(hit);
      });
      assert(covered, "The sticky filename should cover this hunk");
    }
    async function move(direction, keyboard, expected) {
      if (keyboard) {
        await pane.focus();
        await page.keyboard.press(direction === "next" ? "n" : "p");
      } else {
        const button = page.locator(`#diff-${direction}-hunk`);
        if (mobile) await button.tap();
        else await button.click();
      }
      const landed = await markers.nth(expected).evaluate((marker) => {
        const rect = marker.getBoundingClientRect();
        const view = document
          .getElementById("diff-details")
          .getBoundingClientRect();
        const hit = document.elementFromPoint(
          view.left + view.width / 2,
          rect.top + 1,
        );
        return marker === document.activeElement && marker.contains(hit);
      });
      assert(landed, `${direction} should focus readable hunk ${expected + 1}`);
    }
    await placeUnderHeader(2);
    await move("next", false, 3);
    await placeUnderHeader(2);
    await move("prev", true, 2);
    await move("prev", false, 1);
    const inserted = "@@ -1 +1 @@ inserted\n-old\n+new\n";
    host.replaceFiles([file(source, inserted + hunks.join("\n") + "\n")], "");
    await markers.nth(6).waitFor({ state: "attached" });
    await move("next", true, 3);
    await placeUnderHeader(6);
    const heading = group(page, source).locator(".diff-file-heading");
    await heading.evaluate((node) => {
      const measure = node.getBoundingClientRect.bind(node);
      node.measurements = 0;
      node.getBoundingClientRect = () => {
        node.measurements++;
        return measure();
      };
    });
    await markers.evaluateAll((nodes) => {
      for (const node of nodes) {
        const measure = node.getBoundingClientRect.bind(node);
        node.getBoundingClientRect = () => {
          node.measured = true;
          return measure();
        };
      }
    });
    await move("next", true, 0);
    const skipped = await markers.evaluateAll((nodes) => {
      for (const node of nodes) delete node.getBoundingClientRect;
      return nodes.some((node) => !node.measured);
    });
    assert(skipped, "A jump near the end should skip earlier hunk headers");
    const measurements = await heading.evaluate((node) => {
      delete node.getBoundingClientRect;
      return node.measurements;
    });
    assert(
      measurements <= 2,
      "Measure the file heading once per patch and once at the destination",
    );
    await move("prev", false, 6);
  } finally {
    await page.close();
  }
}

async function filterFilesByKeyboard(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 1200, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  if (mobile) {
    await page.addInitScript(() => {
      const match = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        const media = match(query);
        if (query !== "(max-width: 640px)") return media;
        const listen = media.addEventListener.bind(media);
        media.addEventListener = (type, handler, options) => {
          if (type !== "change") return listen(type, handler, options);
          listen(
            type,
            (event) => {
              if (event.matches) {
                window.finishCompactResize = () => handler.call(media, event);
              } else {
                handler.call(media, event);
              }
            },
            options,
          );
        };
        return media;
      };
    });
  }
  try {
    const composed = "config/κόσμος/Μαΐου.conf",
      decomposed = composed.normalize("NFD"),
      changes = [file(composed, settings), file(decomposed, settings)],
      host = mock(changes);
    await host.setup(page);
    await page.goto(`${origin}/?thread=${id}&diff=#token=test`);
    await group(page, composed).waitFor();
    const field = filter(page),
      details = page.locator("#diff-details");
    const currentFile = () => new URL(page.url()).searchParams.get("diff");
    await details.focus();
    await page.keyboard.down("/");
    await page.locator("#diff-filter:focus").waitFor();
    await page.keyboard.down("/");
    await page.keyboard.up("/");
    assert.equal(await field.inputValue(), "");
    if (mobile)
      assert.equal(
        await page.locator("#diff-files-toggle").getAttribute("aria-expanded"),
        "true",
      );
    await field.press("Enter");
    assert.equal(currentFile(), "");
    await field.fill("assets .conf");
    await page.getByText("No matching files", { exact: true }).waitFor();
    await field.press("ArrowUp");
    assert(await field.evaluate((node) => node === document.activeElement));
    await field.press("Enter");
    assert.equal(currentFile(), "");
    await field.fill("Μαΐου".toUpperCase());
    assert.equal(await page.locator("#diff-remaining-count").textContent(), "2");
    const query = "  .CONF\t  ΚΌΣ config";
    await field.fill(query);
    await field.press("/");
    assert.equal(await field.inputValue(), query + "/");
    assert.equal(await page.locator("#diff-remaining-count").textContent(), "2");
    await field.press("ArrowDown");
    assert(
      await nav(page, composed).evaluate((node) => node === document.activeElement),
    );
    await page.keyboard.press("/");
    await page.locator("#diff-filter:focus").waitFor();
    await page.keyboard.down("Enter");
    await group(page, decomposed).waitFor({ state: "hidden" });
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(currentFile(), composed);
    if (mobile) {
      assert.equal(
        await page.locator("#diff-files-toggle").getAttribute("aria-expanded"),
        "false",
      );
      await page.keyboard.press("Enter");
      await page.locator("#diff-all:focus").waitFor();
      await field.focus();
      await page.setViewportSize({ width: 843, height: 390 });
      await page.locator("#diff-files-toggle").waitFor({ state: "hidden" });
      await page.waitForFunction(
        () =>
          !matchMedia("(max-width: 640px)").matches &&
          document.getElementById("diff-files-toggle").getAttribute("aria-expanded") === "false",
      );
      await page.setViewportSize({ width: 390, height: 843 });
      await page.locator("#diff-files-toggle:focus").waitFor({ timeout: 4500 });
      await page.keyboard.press("/");
      await page.locator("#diff-filter:focus").waitFor();
      await page.waitForFunction(
        () => typeof window.finishCompactResize === "function",
      );
      await page.evaluate(() => window.finishCompactResize());
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        "diff-filter",
      );
      assert.equal(await field.inputValue(), query + "/");

      const popout = page.locator("#diff-popout");
      await page.setViewportSize({ width: 843, height: 390 });
      await page.locator("#diff-panel > header #diff-popout").waitFor();
      await popout.focus();
      await page.evaluate(() => {
        window.finishCompactResize = null;
      });
      await page.setViewportSize({ width: 390, height: 843 });
      await page.waitForFunction(
        () => typeof window.finishCompactResize === "function",
      );
      await page.evaluate(() => window.finishCompactResize());
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        "diff-options-toggle",
      );
      assert.equal(
        await page.locator("#diff-options-toggle").getAttribute("aria-expanded"),
        "false",
      );
      await page.keyboard.press("Enter");
      await popout.focus();
      await page.setViewportSize({ width: 843, height: 390 });
      await page.locator("#diff-panel > header #diff-popout").waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        "diff-popout",
      );
    }
    assert.equal(
      await page.locator("#diff-review-progress").textContent(),
      "0/3 viewed",
    );
    await group(page, composed)
      .getByRole("button", { name: "Mark viewed & next", exact: true })
      .click();
    await group(page, decomposed).waitFor();
    assert.equal(currentFile(), decomposed);
    await openDiffControl(page, "files");
    await field.fill(query.normalize("NFD"));
    const remaining = page.locator("#diff-remaining-files"),
      seen = page.locator("#diff-viewed-files");
    await remaining.getByRole("button", { name: decomposed, exact: true }).waitFor();
    await seen.getByRole("button", { name: composed, exact: true }).waitFor();
    assert(await nav(page, image).isHidden());
    assert(await page.locator("#diff-files").evaluate(list => list.clientHeight > 0));
    assert.equal(await page.locator("#diff-remaining-count").innerText(), "1");
    assert.equal(await page.locator("#diff-viewed-count").innerText(), "1");
    async function moveFocus(key, path) {
      await page.keyboard.press(key);
      assert.equal(
        await page.evaluate(() => document.activeElement.dataset.path),
        path,
        `${key} should focus ${path}`,
      );
      assert.equal(currentFile(), decomposed);
    }
    await moveFocus("ArrowUp", composed);
    await moveFocus("ArrowDown", composed);
    await moveFocus("ArrowUp", decomposed);
    await moveFocus("ArrowUp", decomposed);
    await moveFocus("Shift+ArrowDown", decomposed);
    await moveFocus("ArrowDown", composed);
    assert(await group(page, decomposed).isVisible());
    await field.fill(" \t ");
    await nav(page, image).waitFor();
    assert.equal(await page.locator("#diff-remaining-count").innerText(), "2");
    await moveFocus("ArrowDown", image);
    await moveFocus("End", composed);
    await moveFocus("Home", image);
    await moveFocus("ArrowDown", decomposed);
    await moveFocus("ArrowUp", image);
    host.replaceFiles([file(source, original), ...changes], binary);
    await nav(page, source).waitFor();
    await moveFocus("ArrowDown", source);
    await page.keyboard.press("Enter");
    await group(page, source).waitFor();
    assert.equal(currentFile(), source);
    await openDiffControl(page, "files");
    const updates = await nav(page, decomposed).evaluate(button => {
      const observer = new MutationObserver(() => {});
      observer.observe(button.closest("#diff-files"), {
        subtree: true, attributeFilter: ["aria-pressed", "aria-description"],
      });
      button.click();
      const records = observer.takeRecords();
      observer.disconnect();
      return records.map(({ target, attributeName }) => [
        target.dataset.path, attributeName, target.getAttribute(attributeName),
      ]);
    });
    assert.deepEqual(updates.sort(), [
      [source, "aria-pressed", "false"], [decomposed, "aria-pressed", "true"],
    ].sort());
    await group(page, decomposed).waitFor();
    assert.equal(currentFile(), decomposed);
  } finally {
    await page.close();
  }
}

async function filterFilesByChangeType(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1200, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const added = { path: "src/new.ts", kind: { type: "add" }, diff: "new entry\n" };
  const deleted = { path: "src/gone.ts", kind: { type: "delete" }, diff: "old entry\n" };
  const renamed = {
    path: "legacy/index.js",
    kind: { type: "update", move_path: "lib/index.js" },
    diff: settings,
  };
  const mode = "diff --git a/tools/run b/tools/run\nold mode 100644\nnew mode 100755\n";
  const host = mock([added, deleted, renamed, file(config, settings)], binary + mode);
  try {
    await page.addInitScript(() => {
      window.pathCopies = [];
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) {
          if (window.holdPathCopy) {
            await new Promise((_, reject) => { window.denyPathCopy = () => reject(new Error("Clipboard unavailable")); });
          }
          window.pathCopies.push(text);
        },
      } });
    });
    await host.setup(page);
    await page.goto(`${origin}/?thread=${id}&diff=#token=test`);
    await panel(page).waitFor();
    await openDiffControl(page, "files");
    const type = page.getByRole("combobox", { name: "Change type", exact: true });
    const field = filter(page);
    const copy = page.getByRole("button", { name: "Copy paths", exact: true });
    const names = () => page.locator("#diff-files li:not([hidden]) > button[data-path]")
      .evaluateAll(buttons => buttons.map(button => button.dataset.path).sort());
    const check = async (kind, paths) => {
      await type.selectOption(kind);
      assert.deepEqual(await names(), [...paths].sort());
    };
    await nav(page, added.path).waitFor();
    await check("add", [added.path]);
    await check("delete", [deleted.path]);
    await check("update", [config, image, "tools/run"]);
    await check("rename", ["lib/index.js"]);
    await field.fill("LEGACY");
    assert.deepEqual(await names(), ["lib/index.js"]);
    if (mobile) {
      await copy.tap();
      await copy.tap();
      await copy.tap();
    } else await copy.click();
    assert.deepEqual(await page.evaluate(() => window.pathCopies), Array(mobile ? 3 : 1).fill("lib/index.js"));
    await check("delete", []);
    assert(await copy.isDisabled());
    await page.getByText("No matching files", { exact: true }).waitFor();
    await field.fill("");
    await check("rename", ["lib/index.js"]);
    await field.press("Enter");
    await page.waitForURL(url => url.searchParams.get("diff") === "lib/index.js");
    await viewed(page, "lib/index.js").check();
    await openDiffControl(page, "files");
    await page.getByText("All matching files viewed.", { exact: true }).waitFor();
    assert.equal(await page.locator("#diff-viewed-count").textContent(), "1");
    await type.selectOption("");
    const ordered = await page.locator("#diff-files button[data-path]")
      .evaluateAll(buttons => buttons.map(button => button.dataset.path));
    assert.equal(ordered.at(-1), "lib/index.js");
    await copy.click();
    assert.equal(await page.evaluate(() => window.pathCopies.at(-1)), ordered.join("\n"));

    await type.selectOption("rename");
    host.replaceFiles([added, deleted, file("lib/index.js", settings), file(config, settings)], binary + mode);
    await page.getByText("No matching files", { exact: true }).waitFor();
    await check("update", [config, image, "tools/run", "lib/index.js"]);
    host.completeFileChange("edit-added", [file(added.path, settings)]);
    await nav(page, added.path).waitFor();
    await check("add", [added.path]);
    const unusual = "src/note\nwith\ttab.txt";
    host.completeFileChange("add-unusual", [{ ...added, path: unusual }]);
    await page.getByRole("button", { name: unusual, exact: true }).waitFor();
    await page.evaluate(() => { window.holdPathCopy = true; });
    await copy.click();
    await page.waitForFunction(() => typeof window.denyPathCopy === "function");
    host.completeFileChange("unrelated", [file("outside.txt", settings)]);
    await page.locator('#diff-files button[data-path="outside.txt"]').waitFor({ state: "attached" });
    await page.evaluate(() => window.denyPathCopy());
    const manual = page.getByRole("textbox", { name: "Copy these file paths as JSON" });
    const text = JSON.stringify([added.path, unusual]);
    await manual.waitFor();
    assert.deepEqual(await manual.evaluate(node => [node.value, node.selectionStart, node.selectionEnd]), [text, 0, text.length]);
    assert.deepEqual(host.writes, []);
  } finally {
    await page.close();
  }
}

async function filterRenamedFiles(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 1200, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const rename = (path, destination) => ({
      path,
      diff: settings,
      kind: { type: "update", move_path: destination },
    });
    const first = "legacy/Café.json";
    const middle = "api/staging.toml";
    const aggregate = [
      `diff --git a/${first} b/${source}`,
      `--- a/${first}`,
      `+++ b/${source}`,
      settings,
    ].join("\n");
    const host = mock(
      [rename(first, middle), rename(middle, source)],
      aggregate,
    );
    await host.setup(page);
    await page.goto(`${origin}/?thread=${id}&diff=#token=test`);
    await panel(page).waitFor();
    await openDiffControl(page, "files");
    const field = filter(page);
    const row = nav(page, source);
    const empty = page.getByText("No matching files", { exact: true });
    await row.waitFor();
    await field.fill("legacy cache");
    await empty.waitFor();
    for (const query of [
      "CACHE SRC",
      "CAFÉ legacy".normalize("NFD"),
      "TOML api",
    ]) {
      await field.fill(query);
      assert(await row.isVisible(), `Expected ${source} to match ${query}`);
      assert.equal(
        await page.locator("#diff-remaining-count").textContent(),
        "1",
      );
    }
    for (const attribute of ["title", "aria-description"]) {
      const names = await row.getAttribute(attribute);
      assert(names.includes(first) && names.includes(middle));
    }
    await field.press("Enter");
    await page.waitForURL((url) => url.searchParams.get("diff") === source);
    await group(page, source).waitFor();
    assert.equal(await patch(page, source).count(), 1);

    await openDiffControl(page, "files");
    await row.waitFor();
    const revised = "archive/ledger.ini";
    const renames = [rename(first, revised), rename(revised, source)];
    host.replaceFiles(renames, aggregate);
    await empty.waitFor();
    assert(await row.isHidden());
    await field.fill("ledger archive");
    await row.waitFor();
    const description = await row.getAttribute("aria-description");
    assert(description.includes(revised) && !description.includes(middle));

    const added = {
      path: revised,
      kind: { type: "add" },
      diff: "separate ledger\n",
    };
    host.completeFileChange("reuse-intermediate", [added]);
    const reused = nav(page, revised);
    await reused.waitFor();
    assert(await row.isVisible());
    await reused.click();
    await page.waitForURL((url) => url.searchParams.get("diff") === revised);
    await group(page, revised).waitFor();
    assert.match(await patch(page, revised).textContent(), /separate ledger/);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const mobile of [false, true]) {
        await filterFilesByChangeType(b, mobile);
        await filterRenamedFiles(b, mobile);
        await reviewHunkNavigation(b, mobile);
        await filterFilesByKeyboard(b, mobile);
        if (engine === chromium) await review(b, mobile);
        await reviewQueue(b, mobile);
      }
      await loadedFiles(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

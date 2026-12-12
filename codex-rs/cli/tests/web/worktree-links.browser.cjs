const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");
const tid = "00000000-0000-4000-8000-000000000001";
const root = "/sample/weekly export",
  checkout = "/sample/weekly ledger",
  created = "/sample/next export";
const links = `Updated the [isolated worktree](<${checkout}>) and [notes](<${checkout}/notes>). See the [trace](<${checkout}/trace.log#L8>) or [published guide](https://example.org/guide).`;
const msg = (id, text) => ({
  id,
  type: "agentMessage",
  phase: "final_answer",
  text,
});
async function verify(browser, phone) {
  const ctx = await browser.newContext({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    isMobile: phone,
    hasTouch: phone,
  });
  let rpc,
    entries = [
      { path: root, branch: "main" },
      { path: checkout, branch: "weekly" },
    ],
    requests = 0;
  const recorded = (name, text) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-before\n+${text}\n`;
  const previews = [],
    reviews = [],
    errors = [];
  let pagedHistory = false;
  try {
    await fixture([tid], ({ peer, id, method, params }) => {
      rpc = peer;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/resume" || method === "thread/read") {
        reply({
          thread: {
            id: tid,
            name: "Weekly export",
            cwd: root,
            status: { type: "idle" },
            historyMode: "paginated",
            canAcceptDirectInput: true,
          },
          ...(params.initialTurnsPage && {
            initialTurnsPage: {
              data: [
                {
                  id: "earlier",
                  status: "completed",
                  items: [msg("links", links)],
                  diff: recorded("recorded.txt", "recorded session edit"),
                },
              ],
              nextCursor: pagedHistory ? "older" : null,
            },
          }),
        });
        return true;
      }
      if (method === "thread/turns/list" && params.cursor === "older") {
        reply({
          data: [
            {
              id: "oldest",
              status: "completed",
              items: [],
              diff: recorded("older.txt", "older recorded edit"),
            },
          ],
          nextCursor: null,
        });
        return true;
      }
      if (method === "web/worktree/list") {
        assert.equal(params.threadId, tid);
        requests++;
        reply({ worktrees: entries });
        return true;
      }
      if (method === "web/worktree/diff") {
        reviews.push(params);
        reply({
          root: params.path,
          branch: "weekly",
          baseLabel: "Merge base with main",
          baseOid: "c".repeat(40),
          headOid: "d".repeat(40),
          diff: "diff --git a/ledger.txt b/ledger.txt\n--- a/ledger.txt\n+++ b/ledger.txt\n@@ -1 +1 @@\n-before\n+weekly totals\n",
          warnings: [],
        });
        return true;
      }
      return false;
    })(ctx);
    await ctx.route("**/local-file/preview", async (route) => {
      const { path } = route.request().postDataJSON();
      previews.push(path);
      await route.fulfill({
        json: {
          path,
          name: path.split("/").at(-1),
          kind: "directory",
          size: null,
          truncated: false,
          entries: [{ kind: "directory", name: "notes" }],
        },
      });
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.on("pageerror", (e) => errors.push(e.message));
    const params = () => new URL(p.url()).searchParams;
    const thread = p.locator('[data-item-id="links"]');
    const link = thread.getByRole("link", {
      name: "isolated worktree",
      exact: true,
    });
    const action = thread.getByRole("link", {
      name: "View worktree diff",
      exact: true,
    });
    const preview = p.locator("#file-preview[open]"),
      folderAction = preview.getByRole("button", {
        name: "View worktree diff",
        exact: true,
      });
    const diff = p.locator("#diff-panel[open]");
    const inspect = async () => {
      await diff
        .locator(".diff-file")
        .filter({ hasText: "weekly totals" })
        .waitFor();
      assert.equal(params().get("worktree"), checkout);
      assert.equal(params().get("thread"), tid);
      assert.equal(params().get("file"), null);
      assert.deepEqual(reviews.at(-1), {
        threadId: tid,
        path: checkout,
        mode: "branch",
      });
    };
    await p.goto(`${origin}/?thread=${tid}#token=test`);
    await action.waitFor();
    assert.equal(await action.count(), 1);
    assert.equal(requests, 1);
    assert.equal(
      new URL(await link.getAttribute("href")).searchParams.get("file"),
      checkout,
    );
    assert.equal(
      await action.evaluate((n) => n.previousElementSibling.textContent),
      "isolated worktree",
    );
    assert.equal(
      await thread
        .getByRole("link", { name: "published guide" })
        .getAttribute("href"),
      "https://example.org/guide",
    );
    const copy = await thread.locator("p").evaluate(async (p) => {
      const { selectionMarkdown } = await import("/copy-markdown.js");
      const r = new Range();
      r.selectNodeContents(p);
      return selectionMarkdown(p.closest(".rich"), r);
    });
    assert(copy.includes(`[isolated worktree](<${checkout}>)`));
    assert(!copy.includes("worktree=") && !copy.includes("View diff"));
    entries = [...entries, { path: created, branch: "next" }];
    rpc.send(
      JSON.stringify({
        method: "item/completed",
        params: {
          threadId: tid,
          turnId: "earlier",
          item: msg("new-checkout", `Opened [the new worktree](<${created}>).`),
        },
      }),
    );
    await p
      .locator('[data-item-id="new-checkout"] .worktree-diff-link')
      .waitFor();
    assert.equal(requests, 2);
    await action.click();
    await inspect();
    assert.deepEqual(previews, []);
    await diff.getByRole("button", { name: "Close", exact: true }).click();
    await p.waitForFunction(
      () => !new URL(location.href).searchParams.has("diff"),
    );
    await link.click();
    await folderAction.waitFor();
    assert.equal(params().get("file"), checkout);
    assert(
      await preview
        .getByRole("button", { name: "Download folder" })
        .isVisible(),
    );
    await folderAction.click();
    await inspect();
    const copied = await diff
      .locator('[data-new-line="1"]')
      .first()
      .evaluate((cell) => {
        const range = new Range();
        range.selectNodeContents(cell);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const data = new DataTransfer();
        const event = new Event("copy", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: data });
        cell.dispatchEvent(event);
        selection.removeAllRanges();
        return {
          handled: event.defaultPrevented,
          text: data.getData("text/plain"),
        };
      });
    assert(
      copied.handled && copied.text.length > 0,
      "copy from the active diff over a folder preview",
    );
    await p.goBack();
    await preview.waitFor();
    await folderAction.waitFor();
    await diff.waitFor({ state: "hidden" });
    assert.equal(params().get("file"), checkout);
    assert(!params().has("worktree"));
    await preview.locator(".preview-entries a").click();
    await p.waitForFunction(() =>
      document
        .querySelector("#file-preview-path")
        .textContent.endsWith("/notes"),
    );
    await preview.locator(".preview-entries").waitFor();
    assert(!(await folderAction.isVisible()));
    await p.goto(
      `${origin}/?view=file&thread=${tid}&file=${encodeURIComponent(checkout)}`,
    );
    await folderAction.click();
    await inspect();
    await p.reload();
    await inspect();
    pagedHistory = true;
    await openDiffControl(p, "options");
    await p.evaluate(() =>
      window.addEventListener(
        "pagehide",
        () => {
          const empty = document.querySelector("#diff-empty");
          sessionStorage.setItem(
            "outgoing-diff",
            empty.hidden ? "content" : "empty",
          );
        },
        { once: true },
      ),
    );
    await p.locator("#diff-source").selectOption("");
    await diff
      .locator(".diff-file")
      .filter({ hasText: "recorded session edit" })
      .waitFor();
    await diff
      .locator(".diff-file")
      .filter({ hasText: "older recorded edit" })
      .waitFor();
    assert.equal(params().get("view"), "file");
    assert(!params().has("worktree"));
    assert.equal(
      await p.evaluate(() => sessionStorage.getItem("outgoing-diff")),
      "content",
    );
    await p.reload();
    await diff
      .locator(".diff-file")
      .filter({ hasText: "older recorded edit" })
      .waitFor();
    await p.goBack();
    await folderAction.waitFor();
    assert.equal(params().get("file"), checkout);
    await p.goForward();
    await diff
      .locator(".diff-file")
      .filter({ hasText: "older recorded edit" })
      .waitFor();
    await openDiffControl(p, "options");
    await p.locator("#diff-source").selectOption(checkout);
    await inspect();
    await diff.getByRole("button", { name: "Close", exact: true }).click();
    await folderAction.waitFor();
    await diff.waitFor({ state: "hidden" });
    assert.equal(params().get("file"), checkout);
    await folderAction.click();
    await inspect();
    await diff.locator('[data-new-line="1"]').click();
    await diff.locator("#diff-ask").click();
    await p.waitForFunction(() =>
      document.querySelector("#message")?.value.includes("weekly totals"),
    );
    assert.equal(params().get("view"), "session");
    await p.goto(`${origin}/?view=file&file=${encodeURIComponent(checkout)}`);
    await preview.locator(".preview-entries").waitFor();
    assert(!(await folderAction.isVisible()));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const wk = process.argv.includes("--webkit");
    const browser = await (wk ? webkit : chromium).launch(
      wk ? {} : { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
    );
    try {
      await verify(browser, false);
      await verify(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

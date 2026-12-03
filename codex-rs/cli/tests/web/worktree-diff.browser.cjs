// All Git snapshots and daemon responses are synthetic.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const primary = "/example/weekly export";
const linked = "/example/other worktree";
const patch = (path, value) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+${value}\n`;
const paths = ["ledger.txt", "weekly note.md"];
const worktrees = [
  { path: primary, branch: "weekly" },
  { path: linked, branch: null },
];
function nativeReview(root, mode, text, warnings = []) {
  return {
    root,
    branch: worktrees.find((w) => w.path === root)?.branch,
    baseLabel:
      mode === "working"
        ? "HEAD (uncommitted changes)"
        : "Merge base with main",
    baseOid: "a".repeat(40),
    headOid: "b".repeat(40),
    diff: text,
    warnings,
  };
}
async function verify(browser, phone) {
  const ctx = await browser.newContext({
    viewport: { width: phone ? 320 : 1100, height: 760 },
    hasTouch: phone,
    isMobile: phone,
  });
  const reads = [],
    pages = [],
    writes = [],
    errors = [];
  let snapshot = paths.map((p) => patch(p, "first branch edit")).join(""),
    note = [],
    problem = "",
    hold = false,
    release,
    paginatedHistory = false;
  try {
    await fixture([thread], ({ peer, id, method, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      const reject = (message) =>
        peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
      if (method === "thread/resume" || method === "thread/read") {
        reply({
          thread: {
            id: thread,
            cwd: primary,
            name: "Weekly export",
            status: { type: "idle" },
            historyMode: "paginated",
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [
              {
                id: "first-turn",
                status: "completed",
                items: [],
                diff: patch("recorded.txt", "session edit"),
              },
            ],
            nextCursor: paginatedHistory ? "older" : null,
          },
        });
        return true;
      }
      if (method === "thread/turns/list") pages.push(params);
      if (method === "turn/start" || method === "turn/steer")
        writes.push(params);
      if (method === "web/worktree/list") {
        assert.equal(params.threadId, thread);
        reply({ worktrees });
        return true;
      }
      if (method !== "web/worktree/diff") return false;
      reads.push(params);
      assert.equal(params.threadId, thread);
      assert([primary, linked].includes(params.path));
      if (hold) {
        hold = false;
        release = () =>
          reply(
            nativeReview(
              params.path,
              params.mode,
              patch("late.txt", "stale response"),
            ),
          );
      } else if (problem) reject(problem);
      else
        reply(
          nativeReview(
            params.path,
            params.mode,
            params.path === linked
              ? patch("linked.txt", "linked edit")
              : params.mode === "working"
                ? patch(paths[0], "uncommitted edit")
                : snapshot,
            note,
          ),
        );
      return true;
    })(ctx);
    await ctx.addInitScript(() => {
      window.open = (url) => {
        window.openedURL = String(url);
      };
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.on("pageerror", (error) => errors.push(error.message));
    const params = () => new URL(p.url()).searchParams;
    const choose = async (id, value) => {
      await openDiffControl(p, "options");
      await p.locator(`#diff-${id}`).selectOption(value);
    };
    const refresh = async () => {
      await openDiffControl(p, "options");
      await p.locator("#diff-git-refresh").click();
      if (phone) await p.locator("#diff-options-toggle").click();
    };
    const check = (path) =>
      p.getByRole("checkbox", { name: `Mark ${path} as viewed` });
    const waitForTotal = async (n) =>
      p.waitForFunction(
        (n) => document.querySelector("#diff-desktop-count").textContent === n,
        n,
      );
    const waitForText = async (selector, text) =>
      p.locator(selector).filter({ hasText: text }).first().waitFor();
    await p.goto(`${origin}/?thread=${thread}#token=test`);
    await p.locator("#show-diff").click();
    await waitForText(".diff-file", "session edit");
    await choose("source", primary);
    await waitForText(".diff-file", "first branch edit");
    assert.equal(params().get("worktree"), primary);
    assert.equal(params().get("compare"), null);
    assert.equal(await p.locator("#diff-title").textContent(), "Worktree diff");
    assert.match(
      await p.locator("#diff-git-info").textContent(),
      /weekly export · weekly · Merge base with main/,
    );
    assert.equal(await p.locator(".diff-file").count(), 2);
    assert.equal(await p.locator(".diff-edit[data-turn-id]").count(), 0);
    await p.locator("#diff-next-hunk").click();
    await check(paths[0]).check();
    await waitForText("#diff-review-progress", "1/2 viewed");
    await choose("compare", "working");
    await waitForText(".diff-file", "uncommitted edit");
    assert.equal(params().get("compare"), "working");
    assert.equal(await check(paths[0]).isChecked(), false);
    await choose("compare", "branch");
    await waitForTotal("2 files");
    assert(await check(paths[0]).isChecked());
    snapshot =
      patch(paths[0], "revised snapshot") +
      patch(paths[1], "first branch edit");
    await refresh();
    await waitForText(".diff-file", "revised snapshot");
    assert.equal(await check(paths[0]).isChecked(), false);
    hold = true;
    await refresh();
    await p.waitForFunction(
      () => !document.querySelector("#diff-progress").hidden,
    );
    assert.equal(await p.locator(".diff-edit").count(), 0);
    await choose("source", linked);
    await waitForText(".diff-file", "linked edit");
    assert(release);
    release();
    await p.waitForTimeout(60);
    assert.equal(
      await p
        .locator(".diff-file")
        .filter({ hasText: "stale response" })
        .count(),
      0,
    );
    const geometry = await p.locator("#diff-panel").evaluate((panel) => ({
      client: panel.clientWidth,
      scroll: panel.scrollWidth,
    }));
    assert(geometry.scroll <= geometry.client + 1, JSON.stringify(geometry));
    await openDiffControl(p, "files");
    await p.locator('#diff-files button[data-path="linked.txt"]').click();
    assert.equal(params().get("diff"), "linked.txt");
    await openDiffControl(p, "options");
    await p.locator("#diff-popout").click();
    const popup = new URL(await p.evaluate(() => openedURL));
    assert.equal(popup.searchParams.get("worktree"), linked);
    assert.equal(popup.searchParams.get("diff"), "linked.txt");
    assert.equal(popup.searchParams.get("view"), "diff");
    paginatedHistory = true;
    const historyReads = pages.length;
    const detached = await ctx.newPage();
    await detached.goto(popup.href);
    await detached
      .locator(".diff-file")
      .filter({ hasText: "linked edit" })
      .waitFor();
    assert.match(await detached.title(), /Worktree diff/);
    await detached.reload();
    await detached
      .locator(".diff-file")
      .filter({ hasText: "linked edit" })
      .waitFor();
    await detached.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => setTimeout(resolve, 0)),
        ),
    );
    assert.equal(pages.length, historyReads);
    paginatedHistory = false;
    await detached.locator('.diff-file [data-new-line="1"]').click();
    await detached.locator("#diff-ask").click();
    const draft = detached.locator("#message");
    await detached.waitForFunction(() =>
      document.querySelector("#message")?.value.includes("linked edit"),
    );
    const message = await draft.inputValue();
    assert(message.includes("Git branch changes in " + linked));
    assert(
      message.includes("Merge base with main") &&
        message.includes("+linked edit") &&
        message.includes("after 1"),
    );
    assert.equal(new URL(detached.url()).searchParams.has("worktree"), false);
    await detached.close();
    await p.locator("#diff-close").click();
    await p.waitForFunction(
      () => !new URL(location.href).searchParams.has("diff"),
    );
    assert.equal(params().get("thread"), thread);
    assert.equal(await p.locator("#message").inputValue(), "");
    await p.goForward();
    await waitForText(".diff-file", "linked edit");
    problem = "Git could not read this checkout.";
    await refresh();
    await waitForText("#diff-error", problem);
    assert.equal(await p.locator(".diff-file").count(), 0);
    assert.equal(await p.locator("#diff-empty").isVisible(), false);
    problem = "";
    note = ["A large patch was omitted."];
    snapshot = "";
    await choose("source", primary);
    await waitForText("#diff-git-warnings", note[0]);
    await waitForText("#diff-empty", "No file patches were returned.");
    assert.equal(await p.locator("#diff-review-done").isVisible(), false);
    note = [];
    await refresh();
    await waitForText("#diff-empty", "No changes in this Git comparison.");
    await choose("source", "");
    await waitForText(".diff-file", "session edit");
    assert.equal(params().has("worktree"), false);
    const before = reads.length;
    await p.goto(
      `${origin}/?thread=${thread}&diff=&worktree=${encodeURIComponent("/unregistered")}`,
    );
    await waitForText("#diff-error", "not registered");
    assert.equal(await p.locator("#diff-empty").isVisible(), false);
    await p.goto(
      `${origin}/?thread=${thread}&diff=&worktree=${encodeURIComponent(primary)}&compare=invalid`,
    );
    await waitForText("#diff-error", "Unknown Git comparison");
    assert.equal(await p.locator("#diff-empty").isVisible(), false);
    assert.equal(reads.length, before);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const useWebkit = process.argv.includes("--webkit");
    const browser = await (useWebkit ? webkit : chromium).launch(
      useWebkit ? {} : { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
    );
    try {
      for (const phone of [false, true]) await verify(browser, phone);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

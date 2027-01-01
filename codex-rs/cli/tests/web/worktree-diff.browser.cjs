// All Git snapshots and daemon responses are synthetic.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const primary = "/example/weekly export";
const linked = "/example/other/weekly export";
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
    mode,
    branch: worktrees.find((w) => w.path === root)?.branch,
    baseLabel: {
      branch: "Merge base with main",
      working: "HEAD (uncommitted changes)",
      staged: "HEAD (staged changes)",
      unstaged: "Git index (unstaged and untracked changes)",
    }[mode],
    baseOid: mode === "unstaged" ? null : "a".repeat(40),
    headOid: "b".repeat(40),
    diff: text,
    sourceFiles: paths,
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
    sessionReads = [],
    pages = [],
    writes = [],
    errors = [];
  let snapshot = paths.map((p) => patch(p, "first branch edit")).join(""),
    note = [],
    problem = "",
    hold = false,
    release,
    connection,
    paginatedHistory = false;
  try {
    await fixture([thread], ({ peer, id, method, params }) => {
      connection = peer;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      const reject = (message) =>
        peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
      if (method === "web/session/opening" || method === "thread/resume") sessionReads.push({ method, params });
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
        release = (diff = patch("late.txt", "stale response")) =>
          reply(
            nativeReview(
              params.path,
              params.mode,
              diff,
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
              : params.mode === "branch"
                ? snapshot
                : patch(paths[0], `${params.mode === "working" ? "uncommitted" : params.mode} edit`),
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
    const save = p.getByRole("button", { name: "Download full patch", exact: true, includeHidden: true });
    const expectDownload = async (filename, text) => {
      await openDiffControl(p, "options");
      const before = reads.length;
      const [download] = await Promise.all([p.waitForEvent("download"), save.click()]);
      assert.equal(download.suggestedFilename(), filename);
      assert.deepEqual(await readFile(await download.path()), Buffer.from(text));
      assert.equal(reads.length, before);
      if (phone) await p.locator("#diff-options-toggle").click();
    };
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
    assert(await save.isHidden());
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
    const identity = p.locator("#diff-git-info");
    const toggleIdentity = p.getByRole("button", { name: /Worktree details:/ });
    const sourceReads = reads.length;
    if (phone) {
      const options = p.locator("#diff-options-toggle");
      if (await options.getAttribute("aria-expanded") === "true") await options.tap();
      assert.match(await toggleIdentity.innerText(), /Branch changes.*example\/weekly export/s);
      assert(await identity.isHidden());
      await toggleIdentity.tap();
      assert.equal(await toggleIdentity.getAttribute("aria-expanded"), "true");
      await toggleIdentity.press("Tab");
      assert(await identity.evaluate((node) => document.activeElement === node));
      await identity.press("Shift+Tab");
    }
    assert((await identity.innerText()).includes(primary));
    assert((await identity.innerText()).includes("a".repeat(40)));
    if (phone) {
      await toggleIdentity.press("Enter");
      assert(await identity.isHidden());
    } else assert(await toggleIdentity.isHidden());
    assert.equal(reads.length, sourceReads, "Reading worktree details should use the current comparison");
    await expectDownload("branch-changes.patch", snapshot);
    await choose("layout", "unified");
    if (phone) await p.locator("#diff-options-toggle").click();
    const added = p.locator('.diff-code[data-new-line="1"]').filter({ hasText: "first branch edit" }).first();
    await added.click();
    const openFile = p.locator("#diff-open-file"), ask = p.locator("#diff-ask"), extend = p.locator("#diff-extend");
    await openFile.waitFor();
    assert(await ask.isEnabled());
    assert(await extend.isVisible());
    await p.clock.install();
    const paused = await p.evaluate(() => Date.now() + 100);
    await p.clock.pauseAt(new Date(paused));
    hold = true;
    connection.send(JSON.stringify({ method: "account/updated", params: { authMode: "chatgpt" } }));
    await openFile.waitFor({ state: "hidden" });
    assert(await ask.isDisabled());
    assert(await extend.isHidden());
    assert.equal(await p.locator(".diff-code[data-line-selected]").count(), 0);
    await added.focus();
    await p.keyboard.press("ArrowDown");
    assert.equal(await p.locator(".diff-code[data-line-selected]").count(), 0);
    assert(await ask.isDisabled());
    await p.clock.resume();
    await p.waitForFunction(() => document.getElementById("diff-save-comparison").disabled);
    assert.equal(await p.locator(".diff-file").count(), 0);
    const fresh = patch(paths[0], "current account edit");
    await p.waitForFunction(() => !document.getElementById("diff-progress").hidden);
    assert(release);
    release(fresh);
    await waitForText(".diff-file", "current account edit");
    await expectDownload("branch-changes.patch", fresh);
    await refresh();
    await waitForText(".diff-file", "first branch edit");
    await p.locator("#diff-next-hunk").click();
    await check(paths[0]).check();
    await waitForText("#diff-review-progress", "1/2 viewed");
    await choose("compare", "working");
    await waitForText(".diff-file", "uncommitted edit");
    assert.equal(params().get("compare"), "working");
    await expectDownload("uncommitted-changes.patch", patch(paths[0], "uncommitted edit"));
    assert.equal(await check(paths[0]).isChecked(), false);
    for (const [mode, filename] of [
      ["staged", "staged-changes.patch"],
      ["unstaged", "unstaged-and-untracked-changes.patch"],
    ]) {
      await choose("compare", mode);
      await waitForText(".diff-file", `${mode} edit`);
      assert.equal(params().get("compare"), mode);
      await expectDownload(filename, patch(paths[0], `${mode} edit`));
      await p.locator('.diff-code[data-new-line="1"]').filter({ hasText: `${mode} edit` }).first().click();
      assert(await ask.isEnabled());
      if (mode === "staged") assert(await openFile.isHidden());
      else await openFile.waitFor();
    }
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
    assert(await save.isDisabled());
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
    await expectDownload("branch-changes.patch", patch("linked.txt", "linked edit"));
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
    const readCount = sessionReads.length;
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
    const checkoutReads = sessionReads.slice(readCount);
    assert.deepEqual(checkoutReads.map(read => read.method),
      ["web/session/opening", "thread/resume", "web/session/opening", "thread/resume"]);
    assert(checkoutReads.filter(read => read.method === "thread/resume")
      .every(({ params }) => params.excludeTurns && !params.initialTurnsPage));
    paginatedHistory = false;
    await openDiffControl(detached, "options");
    await detached.locator("#diff-source").selectOption("");
    await detached.locator(".diff-file").filter({ hasText: "session edit" }).waitFor();
    assert(sessionReads.at(-1).params.initialTurnsPage);
    await openDiffControl(detached, "options");
    await detached.locator("#diff-source").selectOption(linked);
    await detached.locator(".diff-file").filter({ hasText: "linked edit" }).waitFor();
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
    snapshot = patch(paths[0], "incomplete patch");
    await choose("source", primary);
    await waitForText("#diff-git-warnings", note[0]);
    assert(await save.isDisabled());
    assert.equal(await p.locator("#diff-copy-paths").textContent(), "Copy loaded paths");
    assert(await p.locator("#diff-copy-paths").isEnabled());
    const optionsToggle = p.locator("#diff-options-toggle");
    if (phone && await optionsToggle.getAttribute("aria-expanded") === "true") await optionsToggle.click();
    await p.locator('.diff-code[data-new-line="1"]').filter({ hasText: "incomplete patch" }).click();
    assert(await ask.isEnabled());
    await openFile.waitFor();
    snapshot = "";
    await refresh();
    await waitForText("#diff-git-warnings", note[0]);
    await waitForText("#diff-empty", "No file patches were returned.");
    assert(await p.locator("#diff-copy-paths").isDisabled());
    assert.equal(await p.locator("#diff-review-done").isVisible(), false);
    note = [];
    await refresh();
    await waitForText("#diff-empty", "No changes in this Git comparison.");
    assert(await save.isDisabled());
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
async function verifySource(browser, readOnly) {
  const context = await browser.newContext({
    viewport: { width: readOnly ? 320 : 1100, height: 760 },
    isMobile: readOnly,
    hasTouch: readOnly,
  });
  const target = `${linked}/weekly note.md`;
  const total = "Current total for Québec 📊";
  const expanded = `$Id: ${"a".repeat(40)} $`;
  const selectedText = `${total}\nConfirmed. ${expanded}`;
  const diff = [
    "diff --git a/weekly note.md b/weekly note.md",
    "--- a/weekly note.md",
    "+++ b/weekly note.md",
    "@@ -1,3 +1,3 @@",
    " # Weekly report",
    "-Previous total",
    `+${total}`,
    " Confirmed. $Id$",
    "@@ -6 +6 @@",
    "-Last draft",
    "+Final.",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
    patch("unlisted.txt", "Not advertised by Git"),
  ].join("\n");
  let text = `# Weekly report\n${selectedText}\n\n## Appendix\nFinal.\n\n` +
    "[Jump to appendix](#appendix) or [read the ledger](ledger.txt).\n";
  let fileWatch;
  const writes = [];
  const preferences = { palette: "github", colorScheme: "light" };
  try {
    await fixture([thread], ({ id, peer, method, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/resume" || method === "thread/read") {
        reply({
          thread: {
            id: thread,
            name: "Weekly report",
            cwd: primary,
            status: { type: "idle" },
            canAcceptDirectInput: !readOnly,
          },
          initialTurnsPage: {
            data: [
              {
                id: "turn",
                status: "completed",
                items: [],
                diff: patch("recorded.txt", "recorded change"),
              },
            ],
            nextCursor: null,
          },
        });
      } else if (method === "web/preferences/get") reply(preferences);
      else if (method === "web/preferences/update")
        reply(Object.assign(preferences, params));
      else if (method === "web/filePreview/watch") {
        fileWatch = () => peer.send(JSON.stringify({
          method: "web/filePreview/changed", params: { watchId: params.watchId },
        }));
        reply({});
      } else if (method === "web/worktree/list") reply({ worktrees });
      else if (method === "web/worktree/diff")
        reply({
          ...nativeReview(params.path, params.mode, diff),
          sourceFiles: ["weekly note.md", "logo.png"],
          sourceEncodings: { "weekly note.md": "utf-16le" },
          sourceIdentPaths: ["weekly note.md"],
        });
      else {
        if (method === "turn/start" || method === "turn/steer")
          writes.push(method);
        return false;
      }
      return true;
    })(context);
    await context.route("**/local-file/preview", async (route) => {
      const request = route.request();
      assert.equal(request.method(), "POST");
      assert.deepEqual(request.postDataJSON(), {
        path: target,
        regularFile: true,
        encoding: "utf-16le",
      });
      await route.fulfill({
        json: {
          path: target,
          name: "weekly note.md",
          kind: "text",
          encoding: "utf-16le",
          text,
          size: Buffer.byteLength(text, "utf16le"),
          truncated: false,
        },
      });
    });
    const ticket = "/local-file/download/" + "a".repeat(43);
    await context.route(origin + "/local-file/download", (route) => {
      assert.deepEqual(route.request().postDataJSON(), { path: target, regularFile: true });
      return route.fulfill({ json: { url: ticket } });
    });
    await context.route(origin + ticket, (route) => route.fulfill({
      headers: { "Content-Disposition": 'attachment; filename="weekly-note.md"' },
      body: Buffer.from(text, "utf16le"),
    }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const open = page.locator("#diff-open-file");
    const choose = async (control, value) => {
      await openDiffControl(page, "options");
      await page.locator(`#diff-${control}`).selectOption(value);
      if (readOnly) await page.locator("#diff-options-toggle").click();
    };
    const activate = (button) => (readOnly ? button.tap() : button.click());
    await page.goto(`${origin}/?thread=${thread}#token=test`);
    if (!readOnly) await page.locator("#message").fill("Keep my review draft.");
    await activate(page.locator("#show-diff"));
    await activate(page.locator('.diff-code[data-new-line="1"]'));
    assert(await open.isHidden());
    await choose("source", linked);
    await choose("layout", "unified");
    const file = page.locator("#diff-changes .diff-file").filter({
      has: page.getByRole("button", { name: "weekly note.md", exact: true }),
    });
    const line = (selector) => file.locator(`.diff-code${selector}`);
    const before = line('[data-old-line="2"]');
    const after = line('[data-new-line="2"]');
    const first = line('[data-new-line="1"]');
    const last = line('[data-new-line="3"]');
    const viewed = page.getByRole("checkbox", {
      name: "Mark weekly note.md as viewed",
      exact: true,
    });
    const files = async (mode, changed) => {
      await choose("compare", mode);
      await before.waitFor();
      const raw = page.getByRole("region", { name: /Diff for logo\.png/ });
      await raw.evaluate((block) => {
        const range = document.createRange();
        range.selectNodeContents(block);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert(await open.isHidden());
      await page.evaluate(() => getSelection().removeAllRanges());
      await activate(
        page.locator(".diff-code").filter({ hasText: "Not advertised by Git" }),
      );
      assert(await open.isHidden());
      await viewed.check();
      await activate(
        page
          .locator("#diff-changes")
          .getByRole("button", { name: "weekly note.md", exact: true }),
      );
      await activate(before);
      assert(await open.isHidden());
      await activate(last);
      await activate(page.locator("#diff-extend"));
      await activate(line('[data-new-line="6"]'));
      assert(await open.isHidden());
      if (!changed) {
        const release = Promise.withResolvers();
        const finished = Promise.withResolvers();
        await context.route("**/local-file/preview", async (route) => {
          await release.promise;
          try {
            await route.fallback();
          } finally {
            finished.resolve();
          }
        }, { times: 1 });
        await Promise.all([
          page.waitForRequest("**/local-file/preview", { timeout: 5000 }),
          activate(last),
        ]);
        await activate(before);
        release.resolve();
        await finished.promise;
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert(await open.isHidden());
      }
      await activate(changed ? first : before);
      await activate(page.locator("#diff-extend"));
      await activate(changed ? after : last);
      await assert.doesNotReject(
        open.waitFor(),
        "Mapped worktree lines should offer Open in file",
      );
      if (readOnly) assert(await page.locator("#diff-ask").isDisabled());
      const url = page.url();
      const picked = page.locator(".diff-code[data-line-selected]");
      const original = await picked.allTextContents();
      const [source] = await Promise.all([
        context.waitForEvent("page"),
        activate(open),
      ]);
      try {
        const content = source.locator("#file-preview-content");
        await content
          .getByText(changed ? /Updated after review/ : /Current total/)
          .first()
          .waitFor();
        const location = new URL(source.url());
        assert.equal(location.searchParams.get("view"), "file");
        assert.equal(location.searchParams.get("file"), target);
        assert.equal(location.searchParams.get("encoding"), "utf-16le");
        assert(location.searchParams.get("lineHash"));
        assert.equal(location.searchParams.get("line"), changed ? "1" : "2");
        assert.equal(location.searchParams.get("endLine"), changed ? "2" : "3");
        const mark = content.locator("[data-line-target]");
        if (changed) {
          await source
            .locator("#file-preview-notice")
            .filter({ hasText: /could not verify the selected lines/i })
            .waitFor();
          assert.equal(await mark.count(), 0);
        } else {
          await mark.waitFor();
          assert.equal(await mark.textContent(), selectedText);
          assert.equal(
            location.searchParams.get("lineHash"),
            createHash("sha256").update(selectedText).digest("hex"),
          );
          assert.match(await source.locator("#file-preview-meta").innerText(), /UTF-16LE/);
          await activate(source.getByRole("button", { name: "Find in file", exact: true }));
          const query = source.getByRole("textbox", { name: "Find in file", exact: true });
          await query.fill("Québec 📊");
          await source.locator("#file-preview-find-count").getByText("1 of 1", { exact: true }).waitFor();
          await query.press("Escape");
          await source.evaluate(() => Object.defineProperty(navigator, "clipboard", {
            value: { writeText(link) { window.copiedLink = link; } },
          }));
          await activate(source.getByRole("button", { name: "Copy preview link", exact: true }));
          const copied = new URL(await source.evaluate(() => window.copiedLink));
          assert.deepEqual(Object.fromEntries(copied.searchParams), Object.fromEntries(location.searchParams));
          assert.equal(copied.hash, "");
          await source.goto(copied.href);
          await mark.waitFor();
          assert.equal(await mark.textContent(), selectedText);
          await Promise.all([
            source.waitForRequest((request) => request.url() === origin + ticket && request.method() === "GET"),
            activate(source.getByRole("button", { name: "Download file", exact: true })),
          ]);
          await activate(source.getByRole("button", { name: "Preview", exact: true }));
          const href = async (link) => new URL(await link.getAttribute("href")).searchParams;
          const self = await href(content.getByRole("link", { name: "Jump to appendix" }));
          assert.equal(self.get("encoding"), "utf-16le");
          assert.equal(self.get("anchor"), "appendix");
          const sibling = await href(content.getByRole("link", { name: "read the ledger" }));
          assert.equal(sibling.get("file"), `${linked}/ledger.txt`);
          assert(!sibling.has("encoding"));
          const parent = await href(source.getByRole("link", { name: "Parent directory" }));
          assert.equal(parent.get("file"), linked);
          assert(!parent.has("encoding"));
          text += "\nUpdated on disk.\n";
          fileWatch();
          await content.getByText("Updated on disk.", { exact: true }).waitFor();
          text = text.replace("a".repeat(40), "b".repeat(40));
          await source.reload();
          await source.locator("#file-preview-notice")
            .filter({ hasText: /could not verify the selected lines/i }).waitFor();
          assert.equal(await mark.count(), 0);
        }
      } finally {
        await source.close();
      }
      assert.equal(page.url(), url);
      assert.deepEqual(await picked.allTextContents(), original);
      assert(await viewed.isChecked());
    };
    await files("branch", false);
    text = text.replace("Confirmed.", "Unconfirmed.");
    await Promise.all([
      page.waitForResponse("**/local-file/preview"),
      activate(last),
    ]);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert(await open.isHidden());
    text = "# Weekly report\nUpdated after review\nConfirmed.\n";
    await files("working", true);
    await page.locator("#diff-close").click();
    if (!readOnly)
      assert.equal(
        await page.locator("#message").inputValue(),
        "Keep my review draft.",
      );
    assert.deepEqual(writes, []);
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const useWebkit = process.argv.includes("--webkit");
    const browser = await (useWebkit ? webkit : chromium).launch(
      useWebkit ? {} : { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
    );
    try {
      for (const phone of [false, true]) {
        await verify(browser, phone);
        await verifySource(browser, phone);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

// Run with Playwright installed. The saved initial page omits the first turn.
const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const threadId = "00000000-0000-4000-8000-000000000001";
const noChanges = "00000000-0000-4000-8000-000000000002";
const path = "src/notes file.js",
  second = "README.md",
  unrecorded = "src/not-edited.js";
const firstPatch = "@@ -1 +1 @@\n-first value\n+second value\n";
const secondPatch = "@@ -1 +1 @@\n-second value\n+third value\n";
const readmePatch = "@@ -0,0 +1 @@\n+readme fixture\n";
function fileChange(id, path, diff) {
  return {
    id,
    type: "fileChange",
    status: "completed",
    changes: [{ path, kind: { type: "update" }, diff }],
  };
}
function source() {
  const oldest = {
    id: "first",
    status: "completed",
    items: [
      fileChange("first-file", path, firstPatch),
      fileChange("other-file", second, readmePatch),
    ],
  };
  const mention = {
    id: "reply-links",
    type: "agentMessage",
    text: "[Local line](/project/src/notes%20file.js:1) / [Line range](src/notes%20file.js#L1-L2) / [Unrecorded](src/not-edited.js) / [Guide](https://example.org/guide)",
  };
  const newest = {
    id: "last",
    status: "inProgress",
    items: [fileChange("second-file", path, secondPatch), mention],
  };
  const empty = {
    id: "empty",
    status: "completed",
    items: [
      { id: "empty-message", type: "agentMessage", text: "No file changes." },
    ],
  };
  const state = { reads: 0 };
  state.handle = ({ peer, id, method, params }) => {
    function send(result) {
      peer.send(JSON.stringify({ id, result }));
    }
    if (method === "web/preferences/get") {
      // This suite compares unified patches byte for byte across navigation and live updates.
      send({
        colorScheme: "system",
        palette: "github",
        diffLayout: "unified",
        diffWrap: false,
      });
      return true;
    }
    if (method === "thread/resume") {
      const current = params.threadId === threadId;
      const turn = current ? newest : empty;
      state.peer = peer;
      send({
        thread: {
          id: params.threadId,
          name: current ? "Changed files" : "Empty fixture",
          cwd: "/project",
          status: { type: "idle" },
          canAcceptDirectInput: true,
        },
        initialTurnsPage: {
          data: [turn],
          nextCursor: current ? "older" : null,
        },
      });
      return true;
    }
    if (method === "thread/turns/list" && params.cursor === "older") {
      state.reads++;
      send({ data: [newest, oldest], nextCursor: null });
      return true;
    }
    return false;
  };
  state.publish = (diff) =>
    state.peer.send(
      JSON.stringify({
        method: "turn/diff/updated",
        params: { threadId, turnId: "last", diff },
      }),
    );
  return state;
}
const panel = (p) =>
  p.getByRole("dialog", { name: "Session diff", exact: true });
const changesLink = (root) =>
  root.getByRole("link", { name: `View changes for ${path}`, exact: true });
const fullHeader = (p) => p.locator("#show-diff");
const texts = (p) => panel(p).locator("pre.diff").allTextContents();
async function fillsViewport(page) {
  await page.waitForFunction(() => {
    const d = document.getElementById("diff-panel");
    if (!d?.open) return false;
    const r = d.getBoundingClientRect();
    return (
      (document.getElementById("diff-popout").parentElement.id ===
        "diff-options") ===
        matchMedia("(max-width: 640px)").matches &&
      Math.abs(r.left) < 1 &&
      Math.abs(r.top) < 1 &&
      Math.abs(r.width - innerWidth) <= 1 &&
      Math.abs(r.height - innerHeight) <= 1 &&
      document.documentElement.scrollWidth <= innerWidth + 1
    );
  });
}
async function waitTexts(p, expected) {
  await p.waitForFunction(
    ([matches]) => {
      const n = document.getElementById("diff-panel");
      const text = [...n.querySelectorAll("pre.diff")].map(
        (el) => el.textContent,
      );
      return matches.every((x) => text.includes(x));
    },
    [expected],
  );
}
async function verify(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1365, height: phone ? 710 : 840 },
    hasTouch: phone,
    isMobile: phone,
  });
  try {
    const state = source(),
      page = await context.newPage(),
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await fixture([threadId, noChanges], state.handle)(page);
    await page.route("**/local-file/preview", (route) => {
      const target = route.request().postDataJSON().path;
      const name = target.split("/").pop();
      const text = `Current contents of ${name}\nSecond line`;
      return route.fulfill({
        json: {
          path: target,
          name,
          kind: "text",
          size: text.length,
          text,
          truncated: false,
        },
      });
    });
    await page.goto(origin + "/#token=test");
    await page.locator(`[data-thread-id="${threadId}"]`).click();
    await page.locator('[data-item-id="reply-links"]').waitFor();
    const external = page.getByRole("link", { name: "Guide", exact: true });
    assert.equal(
      await external.getAttribute("href"),
      "https://example.org/guide",
    );
    assert.equal(await external.getAttribute("target"), "_blank");
    const headline = fullHeader(page);
    await headline.waitFor();
    const box = page.locator("#message");
    await box.fill("Keep this draft open");
    if (phone) await headline.tap();
    else await headline.click();
    const modal = panel(page);
    await modal.waitFor();
    const all = modal.getByRole("button", { name: "Full diff", exact: true });
    await waitTexts(page, [firstPatch, secondPatch, readmePatch]);
    assert.equal(state.reads, 1);
    assert.deepEqual(
      (await texts(page)).sort(),
      [firstPatch, secondPatch, readmePatch].sort(),
    );
    await openDiffControl(page, "files");
    const files = modal.getByRole("navigation", { name: "Changed files" });
    assert.equal(
      await files.getByRole("button", { name: path, exact: true }).count(),
      1,
    );
    assert.equal(
      await files.getByRole("button", { name: second, exact: true }).count(),
      1,
    );
    await fillsViewport(page);
    const originalSize = page.viewportSize();
    await page.setViewportSize(
      phone ? { width: 700, height: 320 } : { width: 910, height: 515 },
    );
    await fillsViewport(page);
    await page.setViewportSize(originalSize);
    await fillsViewport(page);
    await openDiffControl(page, "files");
    await files.getByRole("button", { name: path, exact: true }).click();
    await modal.getByRole("heading", { name: path, exact: true }).waitFor();
    assert.deepEqual(await texts(page), [firstPatch, secondPatch]);
    await openDiffControl(page, "files");
    await all.click();
    await waitTexts(page, [firstPatch, secondPatch, readmePatch]);
    // Updating the current turn replaces its provisional per-file patch; previous turns keep their own changes.
    const live =
      "diff --git a/src/notes file.js b/src/notes file.js\n--- a/src/notes file.js\n+++ b/src/notes file.js\n@@ -1 +1 @@\n-second value\n+live replacement\n";
    state.publish(live);
    await modal.getByText("+live replacement", { exact: true }).waitFor();
    assert(!(await texts(page)).includes(secondPatch));
    assert.equal((await texts(page)).filter((x) => x === firstPatch).length, 1);
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(new URL(page.url()).searchParams.get("thread"), threadId);
    const item = page.locator('[data-item-id="second-file"]');
    await changesLink(item.locator("summary")).click();
    await modal.getByRole("heading", { name: path, exact: true }).waitFor();
    const route = new URL(page.url());
    assert.equal(route.searchParams.get("diff"), path);
    assert.equal(route.searchParams.get("turn"), "last");
    await page.goBack();
    await modal.waitFor({ state: "hidden" });
    assert.equal(await box.inputValue(), "Keep this draft open");
    await page.goForward();
    await modal.getByRole("heading", { name: path, exact: true }).waitFor();
    await page.reload();
    await modal.getByRole("heading", { name: path, exact: true }).waitFor();
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("diff"),
    );
    assert.equal(await box.inputValue(), "Keep this draft open");
    if (!(await item.evaluate((el) => el.open)))
      await item.locator("summary").click({ position: { x: 4, y: 4 } });
    await changesLink(item.locator(".tool-content")).click();
    await modal.getByRole("heading", { name: path, exact: true }).waitFor();
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("diff"),
    );
    for (const label of ["Local line", "Line range", "Unrecorded"]) {
      const target = label === "Unrecorded" ? unrecorded : path;
      await page.getByRole("link", { name: label, exact: true }).click();
      const preview = page.locator("#file-preview");
      await preview
        .getByText(`Current contents of ${target.split("/").pop()}`, {
          exact: false,
        })
        .first()
        .waitFor();
      assert.equal(
        new URL(page.url()).searchParams.get("file"),
        `/project/${target}`,
      );
      assert(!(await modal.isVisible()));
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "hidden" });
      assert.equal(new URL(page.url()).searchParams.get("thread"), threadId);
    }
    await box.fill("/diff");
    await box.press("Control+Enter");
    await modal.waitFor();
    await waitTexts(page, [firstPatch, secondPatch, readmePatch]);
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("#back").click();
    await page.locator(`[data-thread-id="${noChanges}"]`).click();
    await fullHeader(page).click();
    await modal
      .getByText("No file changes recorded in this session.", { exact: true })
      .waitFor();
    assert.equal((await texts(page)).length, 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
async function detached(browser) {
  const context = await browser.newContext({
    viewport: { width: 1250, height: 780 },
  });
  try {
    const state = source();
    await fixture([threadId, noChanges], state.handle)(context);
    await context.addInitScript(() => {
      const sent = [];
      window.diffRequests = sent;
      const original = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const { method } = JSON.parse(data);
        if (method) sent.push(method);
        return original.call(this, data);
      };
    });
    const main = await context.newPage();
    await main.goto(origin + `/?thread=${threadId}#token=test`);
    const item = main.locator('[data-item-id="second-file"] summary');
    await changesLink(item).click();
    await panel(main)
      .getByRole("heading", { name: path, exact: true })
      .waitFor();
    const oldAddress = main.url();
    async function detach() {
      const [child] = await Promise.all([
        context.waitForEvent("page"),
        main.locator("#diff-popout").click(),
      ]);
      await fillsViewport(child);
      assert.equal(await child.evaluate(() => window.opener), null);
      for (const id of [
        "catalog",
        "conversation",
        "composer",
        "switch-session",
        "diff-popout",
      ])
        assert(!(await child.locator("#" + id).isVisible()), id);
      assert(
        !(await child.evaluate(() =>
          window.diffRequests.some((m) =>
            [
              "thread/list",
              "thread/loaded/list",
              "web/scheduledWakes",
              "turn/start",
              "thread/start",
            ].includes(m),
          ),
        )),
      );
      return child;
    }
    const child = await detach();
    const src = new URL(child.url());
    assert.equal(src.searchParams.get("view"), "diff");
    assert.equal(src.searchParams.get("thread"), threadId);
    assert.equal(src.searchParams.get("diff"), path);
    assert.equal(src.searchParams.get("turn"), "last");
    assert.equal(src.hash, "");
    await waitTexts(child, [firstPatch, secondPatch]);
    await child.reload();
    await waitTexts(child, [firstPatch, secondPatch]);
    await fillsViewport(child);
    assert.equal(new URL(child.url()).searchParams.get("turn"), "last");
    await panel(child)
      .getByRole("button", { name: second, exact: true })
      .click();
    await waitTexts(child, [readmePatch]);
    assert.equal(main.url(), oldAddress);
    await panel(main)
      .getByRole("heading", { name: path, exact: true })
      .waitFor();
    async function expectClose(page, input) {
      await Promise.all([
        page.waitForEvent("close"),
        input().catch((error) => {
          // The renderer can close before Playwright receives the final input acknowledgement.
          if (!page.isClosed() && !/Page closed/.test(error.message)) throw error;
        }),
      ]);
    }
    await expectClose(child, () => child.keyboard.press("Escape"));
    assert(!main.isClosed());
    await panel(main)
      .getByRole("button", { name: "Full diff", exact: true })
      .click();
    const full = await detach();
    await waitTexts(full, [firstPatch, secondPatch, readmePatch]);
    assert.equal(new URL(full.url()).searchParams.get("diff"), "");
    assert(!new URL(full.url()).searchParams.has("turn"));
    await expectClose(full, () => full.locator("#diff-close").click());
    await fillsViewport(main);
    const archived = await detach();
    await waitTexts(archived, [firstPatch, secondPatch, readmePatch]);
    state.peer.send(
      JSON.stringify({ method: "thread/archived", params: { threadId } }),
    );
    await archived
      .getByRole("heading", { name: "Session unavailable", exact: true })
      .waitFor();
    assert(!(await panel(archived).isVisible()));
    assert(!(await archived.locator("#catalog").isVisible()));
    assert.equal(new URL(archived.url()).searchParams.get("thread"), threadId);
    await archived.close();
    await panel(main)
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await main.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("thread") &&
        !new URL(location.href).searchParams.has("diff"),
    );
    const invalid = await context.newPage();
    await invalid.goto(origin + "/?view=diff&thread=bad#token=test");
    await invalid
      .getByRole("heading", { name: "Session unavailable", exact: true })
      .waitFor();
    assert(!(await invalid.locator("#catalog").isVisible()));
    assert.deepEqual(await invalid.evaluate(() => window.diffRequests), []);
    const direct = await context.newPage();
    await direct.goto(
      origin + "/?view=diff&diff=&thread=" + threadId + "#token=test",
    );
    await waitTexts(direct, [firstPatch, secondPatch, readmePatch]);
    // A user-opened tab with more than one history entry cannot be closed by page script.
    await direct.evaluate(() => history.pushState({}, "", location.href));
    await direct.locator("#diff-close").click();
    await direct.locator("#diff-close-help").waitFor();
    await fillsViewport(direct);
  } finally {
    await context.close();
  }
}
async function verifyFileEnvironments(browser) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const remoteUri = "env://build/project/notes.txt";
    const local = fileChange("local-edit", "notes.txt", firstPatch);
    local.changes[0].pathUri = "env://local/other/a%23b.txt";
    const remote = fileChange("remote-edit", "notes.txt", secondPatch);
    remote.changes[0].pathUri = remoteUri;
    const messages = ["local", "build"].map(environmentId => ({
      id: `message-${environmentId}`, type: "agentMessage", text: "[Notes](notes.txt) and notes.txt:2-3",
      fileEnvironment: { environmentId, cwd: "/at-sampling", workspaceRoots: ["/project"] },
    }));
    await fixture([threadId], ({ id, method, peer }) => {
      if (method !== "thread/resume") return false;
      peer.send(JSON.stringify({ id, result: {
        thread: { id: threadId, name: "File environments", cwd: "/project", status: { type: "idle" } },
        initialTurnsPage: { data: [{ id: "turn", status: "completed",
          diff: "diff --git a/other.txt b/other.txt\n--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-old\n+unrelated\n", items: [
          local, remote,
          { type: "imageGeneration", id: "foreign-image", status: "completed", savedPathDisplay: "D:/foreign/drawing.png" },
          { type: "imageView", id: "remote-image", path: "/project/picture.png", pathUri: "env://build/project/picture.png" },
          ...messages,
        ] }], nextCursor: null },
      } }));
      return true;
    })(page);
    const reads = [];
    await page.route("**/local-file/preview", route => {
      const { path } = route.request().postDataJSON();
      reads.push(path);
      return route.fulfill({ json: { path, name: "a#b.txt", kind: "text", text: "The recorded local file", size: 23, truncated: false } });
    });
    await page.goto(origin + `/?thread=${threadId}#token=test`);
    const item = id => page.locator(`[data-item-id="${id}"]`);
    const localLinks = id => item(id).locator("a.local-file-link");
    await item("message-build").waitFor();
    assert.deepEqual(await localLinks("message-local").evaluateAll(links => links.map(link => link.dataset.localPath)),
      ["/at-sampling/notes.txt", "/at-sampling/notes.txt"]);
    assert.equal(await localLinks("message-build").count(), 0);
    assert.equal(await localLinks("remote-image").count(), 0);
    assert.match(await item("remote-image").textContent(), /env:\/\/build\/project\/picture\.png/);
    assert.equal(await localLinks("remote-edit").count(), 0);
    assert.equal(await localLinks("foreign-image").count(), 0);
    assert.match(await item("foreign-image").textContent(), /D:\/foreign\/drawing\.png/);
    assert.equal(await page.locator("#context-file-list").getByLabel("other.txt", { exact: true }).evaluate(node => node.tagName), "SPAN");
    await localLinks("local-edit").first().click();
    await page.locator("#file-preview").getByText("The recorded local file", { exact: true }).waitFor();
    await page.locator("#file-preview-close").click();
    const review = item("remote-edit").locator("summary").getByRole("link", { name: `View changes for ${remoteUri}` });
    await review.click();
    await panel(page).getByRole("heading", { name: remoteUri, exact: true }).waitFor();
    assert.deepEqual(await texts(page), [secondPatch]);
    assert.deepEqual(reads, ["/other/a#b.txt"]);
    await page.locator("#diff-close").click();
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("diff"));
    const file = localLinks("local-edit").first();
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.append("tag", "one");
      url.searchParams.append("tag", "two");
      url.searchParams.append("thread", "stale");
      url.searchParams.set("side", "stale");
      url.searchParams.set("diff", "old");
      url.searchParams.set("cell", "B2");
      url.searchParams.append("line", "50");
      url.searchParams.append("line", "51");
      history.replaceState(history.state, "", url);
    });
    await file.click();
    await page.locator("#file-preview").getByText("The recorded local file", { exact: true }).waitFor();
    const opened = new URL(page.url());
    assert.deepEqual(opened.searchParams.getAll("tag"), ["one", "two"]);
    assert.deepEqual(opened.searchParams.getAll("thread"), [threadId]);
    assert.equal(opened.searchParams.get("file"), "/other/a#b.txt");
    for (const key of ["side", "diff", "cell", "line"]) assert.equal(opened.searchParams.has(key), false, key);
  } finally {
    await context.close();
  }
}

if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch({
      executablePath: engine === chromium ? process.env.CHROMIUM_EXECUTABLE_PATH : undefined,
    });
    try {
      await verifyFileEnvironments(b);
      for (const touch of [false, true]) await verify(b, touch);
      await detached(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

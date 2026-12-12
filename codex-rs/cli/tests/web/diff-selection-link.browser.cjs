const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, other, side] = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const file = "src/repeated file.js";
const patch =
  "@@ -7,2 +7,2 @@\n-before alpha\n-before beta\n+after alpha\n+after beta\n";
const draft = "Unsent conversation draft";
const copy = (p) =>
  p.getByRole("button", { name: "Copy link to selected lines", exact: true });
const rows = (p) =>
  p.locator("#diff-changes [data-line-selected]").allTextContents();

async function verify(browser, phone) {
  const options = {
    viewport: { width: phone ? 320 : 1360, height: 840 },
    hasTouch: phone,
    isMobile: phone,
  };
  const app = await browser.newContext(options);
  const reader = await browser.newContext(options);
  const input = (l) => (phone ? l.tap() : l.click());
  let mode = "normal",
    sideStorage = "attached",
    latestPeer;
  const calls = [],
    errors = [];
  function rpc({ id, method, params, peer }) {
    const send = (result) => peer.send(JSON.stringify({ id, result }));
    calls.push(method);
    const who = params?.threadId;
    if (method === "thread/read" || method === "thread/resume") {
      if (method === "thread/resume") latestPeer = peer;
      const changes = [
        {
          path: file,
          kind: { type: "update" },
          diff:
            mode === "raw"
              ? "Binary files a/image.bin and b/image.bin differ"
              : patch,
        },
      ];
      if (mode === "ambiguous") changes.push({ ...changes[0] });
      const items = [
        { id: "change-two", type: "fileChange", status: "completed", changes },
      ];
      const turns = [{ id: "later", status: "completed", items }];
      send({
        thread: {
          id: who,
          name: who === side ? "Side" : "Review fixture",
          cwd: "/project",
          status: { type: "idle" },
          canAcceptDirectInput: mode !== "readonly",
          ...(who === side &&
            (sideStorage === "attached"
              ? {
                  attachedToThreadId: main,
                  forkedFromId: main,
                  threadSource: "tui_side_chat",
                }
              : { ephemeral: true, forkedFromId: main })),
        },
        initialTurnsPage: { data: turns, nextCursor: null },
      });
    } else if (method === "web/preferences/get") {
      send({
        palette: "github",
        colorScheme: "system",
        diffLayout: "unified",
        activityGroups: "expanded",
      });
    } else if (method === "web/sideConversation/open") {
      send({ threadId: side, storage: sideStorage });
    } else if (method === "web/sideConversation/list") {
      send({ storage: sideStorage, chats: [{ id: side, name: "Side" }] });
    } else if (method === "web/sideConversation/availability") {
      send({ sideThreadId: side });
    } else if (method === "web/worktree/list") {
      send({ worktrees: [{ path: "/project", branch: "main" }] });
    } else if (method === "web/worktree/diff") {
      send({
        root: "/project",
        mode: "branch",
        branch: "main",
        baseLabel: "Merge base",
        baseOid: "a".repeat(40),
        headOid: "b".repeat(40),
        warnings: [],
        sourceFiles: [file],
        diff:
          "diff --git a/working.txt b/working.txt\n--- a/working.txt\n+++ b/working.txt\n" +
          patch,
      });
    } else return false;
    return true;
  }
  try {
    for (const c of [app, reader]) {
      c.setDefaultTimeout(6000);
      c.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
      await fixture([main, other], rpc)(c);
      await c.addInitScript(() => {
        window.writes = [];
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => {
              window.writes.push(value);
              if (window.clipboardMode === "deny") throw Error("Denied");
              if (window.clipboardMode === "hold")
                return new Promise((resolve, reject) => {
                  window.finishCopy = (ok) =>
                    ok ? resolve() : reject(Error("Denied"));
                });
            },
          },
        });
      });
    }
    const p = await app.newPage(),
      fresh = await reader.newPage();
    // A pasted diff link uses the reader's own established session.
    await fresh.goto(origin + "/#token=reader-fixture");
    const initial =
      origin +
      "/?thread=" +
      main +
      "&privateOption=omit-me#token=source-fixture";
    await p.goto(initial);
    await p.locator('[data-item-id="change-two"] summary').waitFor();
    await p.locator("#message").fill(draft);
    await input(
      p
        .locator('[data-item-id="change-two"] summary')
        .getByRole("link", { name: "View changes for " + file }),
    );
    const panel = p.locator("#diff-panel");
    assert(await copy(p).isHidden());
    const first = p.locator('#diff-changes [data-new-line="7"]'),
      last = p.locator('#diff-changes [data-new-line="8"]');
    await input(first);
    await input(p.locator("#diff-extend"));
    await input(last);
    await copy(p).waitFor();
    const selected = await rows(p),
      address = p.url();
    assert.deepEqual(selected, ["+after alpha\n", "+after beta\n"]);
    await input(copy(p));
    await p
      .getByRole("status")
      .filter({ hasText: "Diff link copied" })
      .waitFor();
    const link = await p.evaluate(() => window.writes.at(-1)),
      url = new URL(link);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/");
    assert.equal(url.username + url.password + url.hash, "");
    assert.deepEqual([...url.searchParams.keys()].sort(), [
      "diff",
      "pick",
      "thread",
      "turn",
      "view",
    ]);
    assert.equal(url.searchParams.get("turn"), "later");
    assert.equal(url.searchParams.get("diff"), file);
    assert.equal(url.searchParams.get("thread"), main);
    assert.equal(url.searchParams.get("view"), "diff");
    const target = JSON.parse(url.searchParams.get("pick"));
    assert.equal(target.length, 4);
    assert.deepEqual(target.slice(0, 2), ["later", file]);
    assert.match(target[2], /^[0-9a-f]{64}$/);
    assert.match(target[3], /^[A-Za-z0-9+/]+={0,2}$/);
    assert(
      !/source-fixture|omit-me|after alpha|before beta/.test(
        decodeURIComponent(link),
      ),
    );
    assert.equal(p.url(), address);
    assert.deepEqual(await rows(p), selected);
    assert.equal(await p.locator("#message").inputValue(), draft);
    const optionsToggle = p.locator("#diff-options-toggle");
    if (await optionsToggle.isVisible()) await input(optionsToggle);
    const [popup] = await Promise.all([
      app.waitForEvent("page"),
      input(p.getByRole("button", { name: "Pop out diff" })),
    ]);
    await copy(popup).waitFor();
    assert.equal(popup.url(), link);
    await popup.close();
    if ((await optionsToggle.getAttribute("aria-expanded")) === "true")
      await input(optionsToggle);
    await fresh.goto(link);
    await copy(fresh).waitFor();
    assert.deepEqual(await rows(fresh), selected);
    assert.equal(
      await fresh.evaluate(() => sessionStorage.getItem("codex-web-token")),
      "reader-fixture",
    );
    await input(copy(fresh));
    assert.equal(await fresh.evaluate(() => window.writes.at(-1)), link);
    await fresh.reload();
    await copy(fresh).waitFor();
    assert.deepEqual(await rows(fresh), selected);
    await input(fresh.locator('#diff-changes [data-old-line="8"]'));
    await input(copy(fresh));
    const changedLink = await fresh.evaluate(() => window.writes.at(-1));
    assert.notEqual(changedLink, link);
    assert.equal(fresh.url(), link);
    await fresh.goto(changedLink);
    await copy(fresh).waitFor();
    assert.deepEqual(await rows(fresh), ["-before beta\n"]);
    await fresh.evaluate(() => {
      const first = document.querySelector(
        '#diff-changes [data-new-line="7"] .diff-line-text',
      );
      const last = document.querySelector(
        '#diff-changes [data-new-line="8"] .diff-line-text',
      );
      const range = new Range();
      range.setStart(first, 0);
      range.setEnd(last, last.childNodes.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await fresh.waitForFunction(
      () =>
        document.querySelectorAll(
          "#diff-changes [data-new-line][data-line-selected]",
        ).length === 2,
    );
    const nativeText = await fresh.evaluate(() => getSelection().toString());
    await input(copy(fresh));
    assert.deepEqual(await rows(fresh), selected);
    assert.equal(
      await fresh.evaluate(() => getSelection().toString()),
      nativeText,
    );

    await p.evaluate(() => {
      window.clipboardMode = "deny";
    });
    await input(copy(p));
    const fallback = p.getByRole("dialog", { name: "Clipboard unavailable" });
    const field = fallback.getByRole("textbox", {
      name: "Copy this diff link",
    });
    await field.waitFor();
    assert.deepEqual(
      await field.evaluate((n) => [
        n.value,
        n.readOnly,
        n.selectionStart,
        n.selectionEnd,
      ]),
      [link, true, 0, link.length],
    );
    await input(fallback.getByRole("button", { name: "Close" }));
    assert.equal(p.url(), address);
    assert.deepEqual(await rows(p), selected);

    await p.evaluate(() => {
      window.clipboardMode = "hold";
    });
    await input(copy(p));
    await p.waitForFunction(() => typeof window.finishCopy === "function");
    await input(p.locator('#diff-changes [data-old-line="7"]'));
    await p.evaluate(() => window.finishCopy(false));
    await p.evaluate(() => new Promise(requestAnimationFrame));
    assert(await fallback.isHidden());
    assert.deepEqual(await rows(p), ["-before alpha\n"]);
    await p.evaluate(() => {
      delete window.finishCopy;
    });
    await input(copy(p));
    await p.waitForFunction(() => typeof window.finishCopy === "function");
    await input(p.locator("#diff-close"));
    await panel.waitFor({ state: "hidden" });
    await input(p.locator("#back"));
    await input(p.locator('.session-row[data-thread-id="' + other + '"]'));
    await p.locator('[data-item-id="change-two"] summary').waitFor();
    await p.evaluate(() => window.finishCopy(true));
    await p.evaluate(() => new Promise(requestAnimationFrame));
    assert(
      await p
        .getByRole("status")
        .filter({ hasText: "Diff link copied" })
        .isHidden(),
    );
    assert(await fallback.isHidden());

    const review = async (params) => {
      await p.goto("about:blank");
      await p.goto(
        origin +
          "/?thread=" +
          main +
          "&view=diff&diff=&" +
          params +
          "#token=source-fixture",
      );
    };
    mode = "ambiguous";
    await review("");
    await input(p.locator('#diff-changes [data-new-line="7"]').first());
    await p.locator("#diff-ask:enabled").waitFor();
    assert(await copy(p).isHidden());
    mode = "raw";
    await review("");
    await p.locator('#diff-changes pre[data-layout="raw"]').evaluate((n) => {
      const r = new Range();
      r.setStart(n.firstChild, 7);
      r.setEnd(n.firstChild, 12);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await p.locator("#diff-ask:enabled").waitFor();
    assert(await copy(p).isHidden());
    mode = "normal";
    await review("");
    await input(p.locator('#diff-changes [data-new-line="7"]'));
    await copy(p).waitFor();
    latestPeer.send(
      JSON.stringify({
        method: "turn/diff/updated",
        params: {
          threadId: main,
          turnId: "later",
          diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -7 +7 @@\n-old\n+changed record\n`,
        },
      }),
    );
    await p
      .locator("#diff-changes")
      .getByText("+changed record", { exact: true })
      .waitFor();
    assert(await copy(p).isHidden());
    assert.deepEqual(await rows(p), []);
    await review("worktree=%2Fproject");
    await input(p.locator('#diff-changes [data-new-line="7"]'));
    await p.locator("#diff-ask:enabled").waitFor();
    assert(await copy(p).isHidden());
    await review("side=" + side);
    await input(p.locator('#diff-changes [data-new-line="7"]'));
    await input(copy(p));
    const sideUrl = new URL(await p.evaluate(() => window.writes.at(-1)));
    assert.equal(sideUrl.searchParams.get("thread"), main);
    assert.equal(sideUrl.searchParams.get("side"), side);
    sideStorage = "temporary";
    await p.goto(
      origin + "/?thread=" + main + "&side=" + side + "#token=source-fixture",
    );
    await input(p.locator("#show-diff"));
    await input(p.locator('#diff-changes [data-new-line="7"]'));
    await p.locator("#diff-ask:enabled").waitFor();
    assert(await copy(p).isHidden());
    if (phone) {
      await p.evaluate(() => localStorage.setItem("codex-duo-layout", "1"));
      await p.setViewportSize({ width: 744, height: 680 });
      await p.goto(origin + "/?thread=" + main + "#token=source-fixture");
      await p.locator('[data-item-id="change-two"] summary').waitFor();
      await input(p.locator('#duo-layout [data-mode="chat-diff"]'));
      await p.locator("#duo-diff > #diff-panel[data-duo-inline]").waitFor();
      await input(p.locator('#diff-changes [data-old-line="7"]'));
      await input(copy(p));
      assert.equal(new URL(p.url()).searchParams.has("diff"), false);
      const inline = new URL(await p.evaluate(() => window.writes.at(-1)));
      assert.equal(inline.searchParams.get("view"), "diff");
      assert(inline.searchParams.get("pick"));
      assert.deepEqual(await rows(p), ["-before alpha\n"]);
    }
    assert.deepEqual(
      calls.filter((m) =>
        [
          "turn/start",
          "turn/steer",
          "thread/start",
          "thread/queue/add",
          "thread/readState/update",
          "web/catalog/readState/update",
        ].includes(m),
      ),
      [],
    );
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
    await reader.close();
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
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

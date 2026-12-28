// Real DOM selection and layout with deterministic recorded patches and a draft-only host callback.
const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");
const { fixture, origin: appOrigin } = require("./row-actions.browser.cjs");
const assets = path.resolve(__dirname, "../../src/agents_web");
const origin = "http://127.0.0.1:3489";
const source =
  "@@ -5,3 +7,3 @@\r\n old context\r\n-one\n-two\n+first edit\n+second edit";
async function verify(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1050, height: 720 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(3000);
    await p.route(`${origin}/**`, async (route) => {
      const file =
        new URL(route.request().url()).pathname.slice(1) || "index.html";
      let text = await fs.readFile(path.join(assets, file), "utf8");
      if (file === "index.html")
        text = text.replace(
          '<script id="browser-app" type="module" src="/app.js"></script>',
          "",
        );
      await route.fulfill({
        body: text,
        contentType: file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html",
      });
    });
    await p.goto(origin);
    await p.locator("#workspace").evaluate((n) => (n.hidden = true));
    await p.evaluate(async (source) => {
      const { installDiffPanel } = await import("/diff-panel.js");
      const { installDiffNavigation } = await import("/navigation.js");
      const { sessionDiff, resolveDiffFile } = await import("/diff.js");
      installDiffNavigation();
      const change = (id, file, diff, kind = { type: "update" }) => ({
        id,
        type: "fileChange",
        status: "completed",
        changes: [{ path: file, diff, kind }],
      });
      window.snapshot = {
        selectedId: "test-session",
        connection: "connected",
        thread: { cwd: "/fixture" },
        preferences: { diffLayout: "unified" },
        turns: [
          {
            id: "old",
            items: [
              change("a", "old.txt", source),
              change("b", "old-only.txt", "@@ -1 +1 @@\n-before\n+after"),
            ],
          },
          {
            id: "new",
            items: [
              change(
                "m",
                "old.txt",
                "@@ -2 +2 @@\n-rename content\n+new content",
                { type: "update", move_path: "new.txt" },
              ),
              change(
                "binary",
                "image",
                "Binary files a/image and b/image differ",
              ),
            ],
          },
        ],
      };
      window.picks = [];
      window.pages = 0;
      window.diffView = installDiffPanel({
        getState: () => snapshot,
        getDiff: (s, id) =>
          sessionDiff(
            id ? s.turns.filter((t) => t.id === id) : s.turns,
            s.thread.cwd,
          ),
        resolveDiffFile,
        savePreferences: async (values) => {
          Object.assign(snapshot.preferences, values);
          diffView.sync();
        },
        loadOlder: async () => {
          pages++;
          snapshot.hasOlderTurns = false;
        },
        onSelect: (...args) => (window.destination = args),
        onAsk: (selection) => picks.push(selection),
        onClose: () => diffView.close(),
      });
      diffView.show();
    }, source);
    const ask = p.locator("#diff-ask"),
      extend = p.locator("#diff-extend");
    const old = p.locator('.diff-edit[data-turn-id="old"]').first();
    const click = async (locator) => (mobile ? locator.tap() : locator.click());
    let read = () => p.evaluate(() => picks.at(-1));
    await click(old.locator('[data-old-line="6"]'));
    await click(ask);
    assert.deepEqual(await read(), {
      threadId: "test-session",
      turnId: "old",
      path: "old.txt",
      oldPath: "old.txt",
      newPath: "old.txt",
      oldLines: "6",
      newLines: null,
      excerpt: "-one\n",
    });
    await click(extend);
    await click(old.locator('[data-old-line="7"]'));
    await click(ask);
    assert.equal((await read()).oldLines, "6–7");
    assert.equal((await read()).excerpt, "-one\n-two\n");
    await openDiffControl(p, "options");
    await p.locator("#diff-layout").selectOption("split");
    if (mobile) await p.locator("#diff-options-toggle").click();
    await p.waitForFunction(
      () => document.querySelector("#diff-panel").dataset.layout === "split",
    );
    assert.equal(await ask.isDisabled(), true);
    await old.evaluate((n) => {
      const left = n.querySelector(
        '[data-old-line="6"] .diff-line-text',
      ).firstChild;
      const right = n.querySelector(
        '[data-new-line="8"] .diff-line-text',
      ).firstChild;
      getSelection().setBaseAndExtent(right, 1, left, 1);
    });
    await ask.waitFor();
    await p.waitForFunction(
      () => !document.querySelector("#diff-ask").disabled,
    );
    assert.equal(await p.evaluate(() => getSelection().toString()), "one\n+");
    await click(ask);
    const visual = await read();
    assert.deepEqual(
      [visual.oldLines, visual.newLines, visual.excerpt],
      ["6", "8", "-one\n+first edit\n"],
    );
    await p.evaluate(() => getSelection().removeAllRanges());
    const pre = old.locator("pre.diff");
    await pre.focus();
    await p.keyboard.press("ArrowDown");
    await p.keyboard.press("Shift+ArrowDown");
    await p.keyboard.press("Enter");
    const keyboard = await read();
    assert.deepEqual(
      [keyboard.oldLines, keyboard.newLines, keyboard.excerpt],
      ["7", "9", "-two\n+second edit"],
    );
    const spaced = p.locator(
      '.diff-edit[data-turn-id="new"] pre[data-layout="raw"]',
    );
    await spaced.evaluate((n) => {
      const r = new Range();
      r.setStart(n.firstChild, 7);
      r.setEnd(n.firstChild, 12);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await p.waitForFunction(
      () => document.querySelector("#diff-line-status").textContent === "image",
    );
    await click(ask);
    assert.deepEqual(
      [
        (await read()).oldLines,
        (await read()).newLines,
        (await read()).excerpt,
      ],
      [null, null, "files"],
    );
    await p.evaluate(() => {
      const blocks = document.querySelectorAll(".diff-edit pre");
      const r = new Range();
      r.setStart(blocks[0].querySelector(".diff-line-text").firstChild, 0);
      r.setEndAfter(blocks[1]);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await p
      .getByText("Select lines within one patch.", { exact: true })
      .waitFor();
    assert(await ask.isDisabled());
    await p.evaluate(() => {
      getSelection().removeAllRanges();
      snapshot.hasOlderTurns = true;
      diffView.show(null, "old", "turn");
    });
    assert.deepEqual(
      await p
        .locator("#diff-files button")
        .evaluateAll((nodes) => nodes.map((n) => n.dataset.path)),
      ["old.txt", "old-only.txt"],
    );
    assert.deepEqual(
      await p
        .locator(".diff-edit")
        .evaluateAll((nodes) => nodes.map((n) => n.dataset.turnId)),
      ["old", "old"],
    );
    assert.equal(await p.evaluate(() => pages), 0);
    await openDiffControl(p, "files");
    await click(p.locator('#diff-files [data-path="old.txt"]'));
    assert.deepEqual(await p.evaluate(() => destination), [
      "old.txt",
      "old",
      "turn",
    ]);
    await openDiffControl(p, "files");
    await click(p.locator("#diff-this-turn"));
    assert.deepEqual(await p.evaluate(() => destination), [
      null,
      "old",
      "turn",
    ]);
    await openDiffControl(p, "files");
    await click(p.locator("#diff-all"));
    assert.deepEqual(await p.evaluate(() => destination), [null, null, null]);
    const first = old.locator(".removed").first();
    await click(first);
    await p.evaluate(() => {
      snapshot.turns = snapshot.turns.map((t, i) =>
        i
          ? t
          : {
              ...t,
              items: [
                {
                  ...t.items[0],
                  changes: [
                    {
                      path: "old.txt",
                      kind: { type: "update" },
                      diff: "@@ -1 +1 @@\n-before\n+replacement",
                    },
                  ],
                },
                ...t.items.slice(1),
              ],
            },
      );
      diffView.sync();
    });
    assert(await ask.isDisabled());
    assert.deepEqual(
      await p
        .locator("#diff-ask-bar")
        .evaluate((n) => [
          n.clientWidth <= document.documentElement.clientWidth,
          n.scrollWidth <= document.documentElement.clientWidth,
        ]),
      [true, true],
    );
  } finally {
    await ctx.close();
  }
}
async function hostDraft(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1024, height: 720 },
  });
  try {
    const id = "00000000-0000-4000-8000-000000000019",
      calls = [];
    const setup = fixture([id], ({ id: requestId, method, params, peer }) => {
      calls.push(method);
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id: requestId,
          result: {
            thread: {
              id: params.threadId,
              name: "Selection fixture",
              cwd: "/fixture",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: {
              data: [
                {
                  id: "first",
                  status: "completed",
                  items: [
                    {
                      type: "fileChange",
                      status: "completed",
                      id: "moved",
                      changes: [
                        {
                          path: "old.txt",
                          kind: { type: "update", move_path: "new.txt" },
                          diff: source,
                        },
                      ],
                    },
                  ],
                },
              ],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    });
    const parent = await ctx.newPage();
    await setup(parent);
    await parent.goto(`${appOrigin}/?thread=${id}#token=test`);
    const mainDraft = parent.locator("#message");
    await mainDraft.fill("Original browser draft");
    await parent.locator("#show-diff").click();
    await parent.locator('#diff-changes .diff-code[data-old-line="6"]').click();
    await parent.locator("#diff-ask").click();
    await parent.waitForFunction(() =>
      document.getElementById("message").value.includes("-one"),
    );
    const before = await mainDraft.inputValue();
    assert.match(before, /^Original browser draft/);
    assert.match(before, /old\.txt → new\.txt/);
    assert.match(before, /before 6/);
    assert.match(before, /turn first/i);
    assert.match(before, /```diff\n-one\n```/);
    assert(await mainDraft.evaluate((el) => el === document.activeElement));

    const detached = await ctx.newPage();
    await setup(detached);
    await detached.addInitScript((sid) => {
      if (!sessionStorage.getItem("fixture-boot")) {
        sessionStorage.setItem(`codex-draft:${sid}`, "Separate window draft");
        sessionStorage.setItem("fixture-boot", "yes");
      }
    }, id);
    await detached.goto(
      `${appOrigin}/?view=diff&thread=${id}&diff=&turn=first&scope=turn#token=test`,
    );
    await detached
      .locator('#diff-changes .diff-code[data-new-line="9"]')
      .click();
    await detached.locator("#diff-ask").click();
    await detached.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("view") === "session" &&
        document.getElementById("message").value.includes("+second edit"),
    );
    const transferred = await detached.locator("#message").inputValue();
    assert.match(transferred, /^Separate window draft/);
    assert.match(transferred, /after 9/);
    assert.match(transferred, /turn first/i);
    assert.equal(new URL(detached.url()).searchParams.get("thread"), id);
    assert(!new URL(detached.url()).searchParams.has("diff"));
    assert.equal(await mainDraft.inputValue(), before);
    assert(
      !calls.some((name) =>
        ["turn/start", "turn/steer", "thread/queue/add"].includes(name),
      ),
    );
  } finally {
    await ctx.close();
  }
}

if (require.main === module)
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      await verify(b, false);
      await verify(b, true);
      await hostDraft(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const session = "00000000-0000-4000-8000-000000000001";
const parent = "00000000-0000-4000-8000-000000000002";
const file = "src/recorded.js";
const text =
  "@@ -5,2 +5,2 @@\n-old first\n-old second\n+new first\n+new second\n";
const copy = (page) =>
  page.getByRole("button", {
    name: "Copy link to selected lines",
    exact: true,
  });
const selected = (page) =>
  page.locator("#diff-changes [data-line-selected]").allTextContents();

async function verify(browser, phone) {
  const options = {
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  };
  const writer = await browser.newContext(options),
    reader = await browser.newContext(options);
  const input = (node) => (phone ? node.tap() : node.click());
  const calls = [],
    errors = [];
  let scenario = "child",
    patchMode = "text",
    lastPeer;
  function reply({ method, id, params, peer }) {
    const send = (result) => peer.send(JSON.stringify({ id, result }));
    const reject = (message) =>
      peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
    calls.push(method);
    if (method === "thread/resume") lastPeer = peer;
    if (
      ["thread/resume", "thread/read", "thread/turns/list"].includes(method)
    ) {
      if (scenario === "denied") {
        reject("Review access denied.");
        return true;
      }
      if (scenario === "lease" && method === "thread/resume") {
        reject("This thread already has an active writer.");
        return true;
      }
      const changes = [
        {
          path: file,
          kind: { type: "update" },
          diff: patchMode === "raw" ? "Binary files a/a and b/a differ" : text,
        },
      ];
      if (patchMode === "ambiguous") changes.push({ ...changes[0] });
      const turn = {
        id: "review-turn",
        status: "completed",
        items: [
          {
            id: "file-change",
            type: "fileChange",
            status: "completed",
            changes,
          },
        ],
      };
      const page = { data: [turn], nextCursor: null };
      const thread = {
        id: session,
        name: "Recorded review",
        cwd: "/project",
        ephemeral: scenario === "ephemeral",
        historyMode: "paginated",
        status: { type: "idle" },
        canAcceptDirectInput:
          scenario === "writable" ? true : scenario === "lease" ? null : false,
        ...(scenario === "child" && {
          parentThreadId: parent,
          source: { subAgent: { thread_spawn: { parent_thread_id: parent } } },
        }),
      };
      if (method === "thread/turns/list") send(page);
      else
        send({
          thread,
          ...(method === "thread/resume" && { initialTurnsPage: page }),
        });
    } else if (method === "web/preferences/get")
      send({
        palette: "github",
        colorScheme: "system",
        activityGroups: "expanded",
        diffLayout: "unified",
      });
    else if (method === "web/worktree/list")
      send({ worktrees: [{ path: "/project", branch: "main" }] });
    else if (method === "web/worktree/diff")
      send({
        root: "/project",
        branch: "main",
        mode: "branch",
        baseLabel: "Merge base",
        baseOid: "a".repeat(40),
        headOid: "b".repeat(40),
        diff:
          "diff --git a/work.txt b/work.txt\n--- a/work.txt\n+++ b/work.txt\n" +
          text,
        sourceFiles: ["work.txt"],
        warnings: [],
      });
    else return false;
    return true;
  }
  try {
    for (const ctx of [writer, reader]) {
      ctx.setDefaultTimeout(6000);
      ctx.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
      await fixture([session], reply)(ctx);
      await ctx.addInitScript(() =>
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => {
              window.lastCopy = value;
            },
          },
        }),
      );
    }
    const p = await writer.newPage(),
      r = await reader.newPage();
    await r.goto(origin + "/#token=reader");
    async function open(page, standalone = false, query = "") {
      await page.goto("about:blank");
      await page.goto(
        origin +
          "/?thread=" +
          session +
          (standalone ? "&view=diff&diff=" : "") +
          query +
          "#token=sender",
      );
      if (!standalone) {
        await page.locator('[data-item-id="file-change"] summary').waitFor();
        await input(page.locator("#show-diff"));
      }
    }
    const draftSnapshot = (page) =>
      page.evaluate(() =>
        Object.entries(sessionStorage).filter(([key]) =>
          /(?:^|:)codex-draft:/.test(key),
        ),
      );
    async function noAsk(page, expected) {
      const address = page.url(),
        draft = await draftSnapshot(page);
      assert(await page.locator("#diff-ask").isDisabled());
      await page.locator("#diff-changes pre.diff-patch").first().press("Enter");
      // Invoke the handler directly too: permission may have changed since the last paint.
      await page.locator("#diff-ask").evaluate((b) => b.onclick());
      assert.deepEqual(await selected(page), expected);
      assert.deepEqual(await draftSnapshot(page), draft);
      assert.equal(page.url(), address);
    }
    let link;
    for (scenario of ["child", "lease"]) {
      const start = calls.length;
      await open(p);
      await input(p.locator('#diff-changes [data-old-line="5"]'));
      await copy(p).waitFor();
      await input(p.locator("#diff-extend"));
      await input(p.locator('#diff-changes [data-old-line="6"]'));
      const exact = ["-old first\n", "-old second\n"];
      assert.deepEqual(await selected(p), exact);
      await noAsk(p, exact);
      const address = p.url(),
        draft = await draftSnapshot(p);
      await input(copy(p));
      link = await p.evaluate(() => window.lastCopy);
      const url = new URL(link);
      assert.equal(url.searchParams.get("thread"), session);
      assert.equal(url.hash, "");
      assert(url.searchParams.get("pick"));
      assert.equal(p.url(), address);
      assert.deepEqual(await draftSnapshot(p), draft);
      await r.goto(link);
      await copy(r).waitFor();
      await noAsk(r, exact);
      assert.equal(
        await r.evaluate(() => sessionStorage.getItem("codex-web-token")),
        "reader",
      );
      await r.reload();
      await copy(r).waitFor();
      await noAsk(r, exact);
      await input(copy(r));
      assert.equal(await r.evaluate(() => window.lastCopy), link);
      if (scenario === "lease")
        for (const method of [
          "thread/resume",
          "thread/read",
          "thread/turns/list",
        ])
          assert(calls.slice(start).includes(method), method);
    }
    scenario = "denied";
    await r.reload();
    await r
      .getByRole("heading", { name: "Session unavailable", exact: true })
      .waitFor();
    assert.match(
      await r.locator("#session-window-message").textContent(),
      /Review access denied/,
    );
    assert(await copy(r).isHidden());
    assert.deepEqual(await selected(r), []);
    scenario = "ephemeral";
    await open(p);
    await input(p.locator('#diff-changes [data-new-line="5"]'));
    await p.getByText("This session is read-only.", { exact: true }).waitFor();
    assert(await copy(p).isHidden());
    assert.deepEqual(await selected(p), []);
    scenario = "child";
    patchMode = "ambiguous";
    await open(p, true);
    await input(p.locator('#diff-changes [data-new-line="5"]').first());
    await p.locator("#diff-ask-bar[data-feedback]").waitFor();
    assert(await copy(p).isHidden());
    assert.deepEqual(await selected(p), []);
    patchMode = "raw";
    await open(p, true);
    await p.locator('#diff-changes pre[data-layout="raw"]').evaluate((n) => {
      const range = new Range();
      range.setStart(n.firstChild, 0);
      range.setEnd(n.firstChild, 6);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await p.getByText("This session is read-only.", { exact: true }).waitFor();
    assert(await copy(p).isHidden());
    assert(await p.locator("#diff-ask").isDisabled());
    patchMode = "text";
    await open(p, true, "&worktree=%2Fproject");
    await input(p.locator('#diff-changes [data-new-line="5"]'));
    assert.deepEqual(await selected(p), ["+new first\n"]);
    assert(await copy(p).isHidden());
    assert(await p.locator("#diff-ask").isHidden());

    // Change the live client's capability in the same event as Ask, before its draft-ownership await resumes.
    await writer.route(origin + "/fixture-client.js", (route) =>
      route.fulfill({
        path: path.resolve(__dirname, "../../src/agents_web/daemon.js"),
        contentType: "text/javascript",
      }),
    );
    await writer.route(origin + "/daemon.js", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `
      export * from "./fixture-client.js";
      import { createAgentClient as create } from "./fixture-client.js";
      export function createAgentClient(options) {
        const client = create(options);
        window.fixtureThread = () => client.state.thread;
        return client;
      }`,
      }),
    );
    scenario = "writable";
    await open(p, true);
    await input(p.locator('#diff-changes [data-new-line="5"]'));
    await copy(p).waitFor();
    assert(await p.locator("#diff-ask").isEnabled());
    const address = p.url(),
      draft = await draftSnapshot(p);
    await p.evaluate(async () => {
      const pending = document.querySelector("#diff-ask").onclick();
      window.fixtureThread().canAcceptDirectInput = false;
      await pending;
    });
    await p.getByText("This session is read-only.", { exact: true }).waitFor();
    assert.equal(p.url(), address);
    assert.deepEqual(await draftSnapshot(p), draft);
    await noAsk(p, ["+new first\n"]);
    lastPeer.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: session },
      }),
    );
    await p
      .getByRole("heading", { name: "Session unavailable", exact: true })
      .waitFor();
    assert(await copy(p).isHidden());
    assert.deepEqual(await selected(p), []);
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
    await writer.close();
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

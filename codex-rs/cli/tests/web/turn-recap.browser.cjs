const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const [thread, previous, current] = [1, 2, 3].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const workspace = "/workspace/catalog",
  source = "src/cache.ts",
  testFile = "test/cache.test.ts",
  previousFile = "docs/cache.md";
const prompt =
  "Check why empty cache entries miss, update the parser, and show which tests cover the change.";
const rawRead = "cat src/cache.ts && cat src/options.ts",
  rawList = "ls -a src",
  rawSearch = "rg --line-number cache test",
  rawMixed = "cat src/cache.ts && rg expiry test",
  rawUnknown = "rg -l fallback .",
  rawFail = "node --test test/cache.test.ts";
const text = (id, value) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text: value }],
});
const answer = (id, phase, value) => ({
  id,
  type: "agentMessage",
  phase,
  text: value,
});
const command = (id, cmd, actions, exitCode = 0, output = "") => ({
  id,
  type: "commandExecution",
  cwd: workspace,
  command: cmd,
  commandActions: actions,
  exitCode,
  status: exitCode ? "failed" : "completed",
  durationMs: 350,
  aggregatedOutput: output,
});
const read = (path) => ({
  type: "read",
  command: `cat ${path}`,
  path: `${workspace}/${path}`,
  name: path.split("/").at(-1),
});
const search = (query, path, cmd) => ({
  type: "search",
  command: cmd,
  query,
  path,
});
const change = (id, path, left, right) => ({
  id,
  type: "fileChange",
  status: "completed",
  changes: [
    {
      kind: { type: "update" },
      path,
      diff: `@@ -1 +1 @@\n-${left}\n+${right}\n`,
    },
  ],
});
const turn = (id, durationMs, items) => ({
  id,
  status: "completed",
  itemsView: "full",
  items,
  durationMs,
});
const turns = [
  turn(previous, undefined, [
    text("ask-earlier", "List the documented cache policy."),
    command("read-earlier", `cat ${previousFile}`, [read(previousFile)]),
    change("old-edit", previousFile, "Cache notes", "Cache policy"),
    answer("old-reply", "final_answer", "I updated the cache policy notes."),
  ]),
  turn(current, 101000, [
    text("ask-current", prompt),
    command("read", rawRead, [read(source), read("src/options.ts")]),
    command("list", rawList, [
      { type: "listFiles", command: rawList, path: "src" },
    ]),
    command("search", rawSearch, [search("cache", "test", rawSearch)]),
    command(
      "failed",
      rawFail,
      [{ type: "unknown", command: rawFail }],
      1,
      "Expected a cache hit, received a miss.",
    ),
    answer(
      "note",
      "commentary",
      "The cache is treating an empty value as a miss. I’ll update the lookup and add a regression test.",
    ),
    command("mixed", rawMixed, [
      read(source),
      search("expiry", "test", "rg expiry test"),
    ]),
    command("unknown", rawUnknown, [{ type: "unknown", command: rawUnknown }]),
    change("edit", source, "if (!entry) return;", "if (entry == null) return;"),
    change("edit-again", source, "return true;", "return entry;"),
    change(
      "add-test",
      testFile,
      "expect(hit).toBe(false);",
      "expect(hit).toBe(true);",
    ),
    {
      id: "inspect",
      type: "mcpToolCall",
      server: "catalog",
      tool: "diagnostics",
      arguments: { scope: "cache" },
      result: { warnings: 0 },
      status: "completed",
    },
    answer(
      "final",
      "final_answer",
      "**The empty-cache regression passes.** The lookup now distinguishes an empty value from a missing entry. The new test checks both cases.",
    ),
  ]),
];
function sample(scope, records = turns) {
  return fixture([thread], ({ id, method, peer, params }) => {
    const result = (v) => peer.send(JSON.stringify({ id, result: v }));
    if (method === "web/preferences/get")
      result({
        colorScheme: "dark",
        palette: "github-dimmed",
        desktopActivityGroups: "collapsed",
        mobileActivityGroups: "collapsed",
        copyFormat: "raw",
      });
    else if (method === "thread/list")
      result({
        data:
          params.sectionId || params.sourceKinds?.length
            ? []
            : [
                {
                  id: thread,
                  name: "Empty cache entries",
                  cwd: workspace,
                  status: { type: "idle" },
                  historyMode: "paginated",
                  canAcceptDirectInput: true,
                },
              ],
        nextCursor: null,
      });
    else if (method === "thread/resume")
      result({
        thread: {
          id: thread,
          name: "Empty cache entries",
          cwd: workspace,
          status: { type: "idle" },
          canAcceptDirectInput: true,
        },
        model: "gpt-5.4",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        activePermissionProfile: { id: ":workspace" },
        sandbox: { type: "workspaceWrite" },
        initialTurnsPage: { data: records.toReversed(), nextCursor: null },
      });
    else if (method === "thread/turns/list" && params.itemsView === "full")
      result({ data: records.toReversed(), nextCursor: null });
    else if (method === "web/permissionModes/list")
      result({
        modes: [
          { id: ":workspace", label: "Ask for approval", disabledReason: null },
        ],
      });
    else {
      if (
        method === "turn/start" ||
        method === "turn/steer" ||
        method === "thread/readState/update"
      )
        scope?.push(method);
      return false;
    }
    return true;
  });
}
const tools = (p, itemId) =>
  p.locator(`#messages details[data-item-id="${itemId}"]`);
async function sourceIsExact(p, itemId, cmd, rawExpected) {
  const tool = tools(p, itemId);
  const parent = tool.locator(
    "xpath=ancestor::details[contains(@class,'activity-group')]",
  );
  if ((await parent.count()) && !(await parent.evaluate((n) => n.open)))
    await parent.locator(":scope > summary").click();
  const summary = tool.locator(":scope > summary");
  await summary.waitFor();
  if (rawExpected)
    assert(
      (await summary.innerText()).includes(cmd),
      "Unclassified commands retain their raw preview",
    );
  if (!(await tool.evaluate((n) => n.open))) await summary.click();
  const source = tool.locator(".command");
  await source.waitFor();
  assert.equal(await source.textContent(), cmd);
  await source.evaluate((n) => {
    const r = new Range();
    r.selectNodeContents(n);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await p.keyboard.press("Control+c");
  await p.waitForFunction(
    async (value) => (await navigator.clipboard.readText()) === value,
    cmd,
  );
  await summary.click();
  return summary;
}
async function verify(b, phone) {
  const ctx = await b.newContext({
    viewport: { width: phone ? 320 : 1280, height: phone ? 750 : 850 },
    isMobile: phone,
    hasTouch: phone,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const p = await ctx.newPage(),
      writes = [];
    await sample(writes)(p);
    await p.goto(`${origin}/?thread=${thread}#token=test`);
    const recap = p.locator(`.turn-recap[data-turn-id="${current}"]`);
    await recap.waitFor();
    const failed = recap.getByRole("button", { name: /1 failed/i }),
      files = recap.locator("button,a").filter({ hasText: /2 files changed/i });
    await failed.waitFor();
    await files.waitFor();
    const summaryText = await recap.innerText();
    assert.match(summaryText, /6 commands/);
    assert.match(summaryText, /1 tool call/);
    assert.equal(await recap.locator(".recap-duration").innerText(), "1m 41s");
    const earlier = p.locator(`.turn-recap[data-turn-id="${previous}"]`);
    await earlier.waitFor();
    assert(!/failed/.test(await earlier.innerText()));
    assert.equal(await earlier.locator(".recap-duration").count(), 0);
    const user = p.locator('#messages [data-item-id="ask-current"]'),
      end = p.locator('#messages [data-item-id="final"]'),
      note = p.locator('#messages [data-item-id="note"]');
    const shape = await user.evaluate((n) => {
      const list = document.getElementById("messages").getBoundingClientRect(),
        bubble = n.getBoundingClientRect(),
        text = n.querySelector(".plain"),
        r = new Range();
      r.selectNodeContents(text);
      return {
        left: bubble.left - list.left,
        right: list.right - bubble.right,
        align: getComputedStyle(text).textAlign,
        rows: new Set([...r.getClientRects()].map((rect) => rect.top)).size,
      };
    });
    assert(
      shape.left > shape.right + 3 && shape.right < 8,
      "User prompt is aligned with the right edge",
    );
    assert(
      ["left", "start"].includes(shape.align),
      "Wrapped prompt text reads from the left",
    );
    if (phone) {
      assert(shape.rows >= 2);
      for (const action of [files, failed]) {
        const box = await action.boundingBox();
        assert(box.height >= 44 && box.width >= 44);
      }
    }
    assert(
      await end.evaluate(
        (n) =>
          n.classList.contains("turn-final-answer") &&
          Number.parseFloat(getComputedStyle(n).marginTop) > 0,
      ),
    );
    assert(
      !(await note.evaluate((n) => n.classList.contains("turn-final-answer"))),
    );
    assert.equal(await end.locator(".speaker").innerText(), "Codex");
    assert.equal(await note.getAttribute("data-phase"), "commentary");
    await p.locator("#message").fill("Keep my draft");
    const bad = tools(p, "failed"),
      outer = bad.locator(
        "xpath=ancestor::details[contains(@class,'activity-group')]",
      );
    assert(!(await outer.evaluate((n) => n.open)));
    assert(!(await bad.evaluate((n) => n.open)));
    await failed.focus();
    await p.keyboard.press("Enter");
    await bad
      .locator(".command-output")
      .getByText("Expected a cache hit, received a miss.", { exact: true })
      .waitFor();
    assert(await bad.evaluate((n) => n.open));
    assert(await outer.evaluate((n) => n.open));
    assert(
      await bad
        .locator("summary")
        .evaluate((n) => n === document.activeElement),
    );
    assert(!new URL(p.url()).searchParams.has("diff"));
    const hasVisibleProblem = await bad.evaluate((n) => {
      const r = n.firstElementChild.getBoundingClientRect(),
        h = document.getElementById("history").getBoundingClientRect();
      return r.top >= h.top - 1 && r.top < h.bottom;
    });
    assert(hasVisibleProblem);
    for (const [item, cmd, words] of [
      ["read", rawRead, ["Read", "cache.ts", "options.ts"]],
      ["list", rawList, ["List", "src"]],
      ["search", rawSearch, ["Search", "cache"]],
      ["mixed", rawMixed, ["Read", "Search", "expiry"]],
      ["unknown", rawUnknown, []],
    ]) {
      const summary = await sourceIsExact(p, item, cmd, !words.length);
      const contents = await summary.innerText();
      for (const word of words)
        assert(
          contents.toLowerCase().includes(word.toLowerCase()),
          `${item} has recorded ${word}`,
        );
    }
    if (phone) await files.tap();
    else await files.click();
    const diff = p.getByRole("dialog", { name: "Session diff", exact: true });
    await diff.waitFor();
    const route = new URL(p.url()).searchParams;
    assert.equal(route.get("thread"), thread);
    assert.equal(route.get("diff"), "");
    assert.equal(route.get("turn"), current);
    assert.equal(route.get("scope"), "turn");
    await openDiffControl(p, "files");
    const nav = diff.getByRole("navigation", { name: "Changed files" });
    await nav.getByRole("button", { name: source, exact: true }).waitFor();
    await nav.getByRole("button", { name: testFile, exact: true }).waitFor();
    assert.equal(
      await nav
        .getByRole("button", { name: previousFile, exact: true })
        .count(),
      0,
    );
    if (phone) await p.locator("#diff-files-toggle").tap();
    await p.keyboard.press("Escape");
    await diff.waitFor({ state: "hidden" });
    assert.equal(await p.locator("#message").inputValue(), "Keep my draft");
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    assert.deepEqual(writes, []);
  } finally {
    await ctx.close();
  }
}
async function partialAndMultipleFailures(browser) {
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage(),
      record = {
        ...turns[1],
        itemsView: "summary",
        items: [
          ...turns[1].items.slice(0, -1),
          command(
            "failed-later",
            "node verify-fixtures.js",
            [],
            2,
            "Fixtures unavailable.",
          ),
          turns[1].items.at(-1),
        ],
      };
    await sample(null, [record])(page);
    await page.goto(`${origin}/?thread=${thread}#token=test`);
    const recap = page.locator(`.turn-recap[data-turn-id="${current}"]`);
    await recap
      .getByText(/partial|incomplete|loaded|recorded only/i)
      .first()
      .waitFor();
    const button = recap.getByRole("button", { name: /2 failed/i });
    await button.click();
    await tools(page, "failed").locator(".command-output").waitFor();
    await button.click();
    await tools(page, "failed-later").locator(".command-output").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), thread);
    assert.equal(new URL(page.url()).searchParams.has("diff"), false);
  } finally {
    await ctx.close();
  }
}
async function recoveryTranscript(browser) {
  const token = "65be060c-8774-46d7-9330-64eb300685eb";
  const carrier = `[Codex stream retry ${token}]\nStop unless the local recovery hook admits this retry.`;
  const admission = `Recovery admission for ${token}. Continue the original unfinished request from this thread using its saved scope and permissions. Verify the outcome of any earlier action before repeating it. Honor all newer user instructions and pending human decisions.`;
  const eof =
    "stream disconnected before completion: stream closed before response.completed";
  const retry = { ...text("carrier", carrier), clientId: token };
  const steered = "00000000-0000-4000-8000-000000000004";
  const records = [
    {
      ...turn(previous, 3000, [text("literal", carrier)]),
      status: "failed",
      error: { message: eof },
    },
    {
      ...turn(steered, 3000, [
        { ...retry, id: "retry-before-steer" },
        text("steer", "Use the revised request"),
      ]),
      status: "failed",
      error: { message: eof },
    },
    {
      ...turn(current, 3000, [
        retry,
        {
          id: "hook",
          type: "hookPrompt",
          fragments: [
            { text: admission, hookRunId: "first" },
            { text: "Other hook output", hookRunId: "second" },
          ],
        },
        answer("partial", "commentary", "Saved progress"),
      ]),
      status: "failed",
      error: { message: eof },
    },
  ];
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await sample(null, records)(page);
    await page.goto(`${origin}/?thread=${thread}#token=test`);
    await page.locator('[data-item-id="partial"]').waitFor();
    assert.equal(
      await page.locator('[data-item-id="carrier"]').count(),
      0,
      "generated retry prompt stays quiet",
    );
    assert.match(
      await page.locator('[data-item-id="literal"]').textContent(),
      /Codex stream retry/,
    );
    assert.equal(
      await page.locator('[data-item-id="retry-before-steer"]').count(),
      0,
    );
    await page.getByText("Use the revised request", { exact: true }).waitFor();
    assert.equal(await page.locator(".turn-error").count(), 2);
    assert.equal(
      await page.locator(`.turn-recap[data-turn-id="${steered}"]`).count(),
      1,
    );
    assert.equal(
      await page.locator(`.turn-recap[data-turn-id="${current}"]`).count(),
      0,
    );
    const hook = page.locator('details[data-item-id="hook"]');
    await hook.locator("summary").click();
    await hook.locator(".tool-content").waitFor();
    assert.match(await hook.textContent(), /Other hook output/);
    assert.doesNotMatch(await hook.textContent(), /Recovery admission/);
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
      for (const phone of [false, true]) await verify(b, phone);
      await partialAndMultipleFailures(b);
      await recoveryTranscript(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { sample, turns, thread, current, previous };

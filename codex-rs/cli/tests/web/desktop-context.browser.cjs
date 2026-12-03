// The contextual panel reads already-loaded turns and only occupies space in a wide session.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const file = (name, diff = "@@ -1 +1 @@\n-before\n+after\n") => ({
  path: name,
  kind: { type: "update" },
  diff,
});
const steps = [
  { step: "Inspect layout", status: "completed" },
  { step: "Verify changes", status: "inProgress" },
  { step: "Check keyboard controls", status: "pending" },
];
const old = {
  id: "t1",
  status: "completed",
  plan: { steps: [{ step: "Previous plan", status: "completed" }] },
  items: [
    {
      type: "fileChange",
      id: "edit-1",
      status: "completed",
      changes: [file("src/view.js"), file("tests/view.js")],
    },
  ],
};
const last = {
  id: "t2",
  status: "inProgress",
  items: [
    {
      id: "reply",
      type: "agentMessage",
      text:
        "Reviewing the updated content. " +
        "A line of recorded conversation.\n\n".repeat(50),
    },
  ],
};
const initial = {
  id,
  name: "Layout fixture",
  cwd: "/project",
  historyMode: "paginated",
  canAcceptDirectInput: true,
  status: { type: "active", activeFlags: [] },
};
async function checkComposerEdges(page) {
  await page.waitForFunction(
    () => {
      const transcript = document
        .querySelector("#messages")
        .getBoundingClientRect();
      return ["#composer", ".composer-meta"].every((selector) => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return (
          Math.abs(box.left - transcript.left) < 1 &&
          Math.abs(box.right - transcript.right) < 1
        );
      });
    },
    null,
    { timeout: 2_000 },
  );
}
async function test(browser, mode) {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 860 },
    reducedMotion: "reduce",
  });
  try {
    let peer;
    const seen = [];
    let preferences = {
      colorScheme: "system",
      palette: "github",
      activityGroups: "auto",
    };
    await fixture([id, other], ({ peer: socket, id: rid, method, params }) => {
      peer = socket;
      seen.push(method);
      if (["web/preferences/get", "web/preferences/update"].includes(method)) {
        preferences = { ...preferences, ...params };
        socket.send(JSON.stringify({ id: rid, result: preferences }));
        return true;
      }
      if (method !== "thread/resume") return false;
      const selected = params.threadId === id;
      socket.send(
        JSON.stringify({
          id: rid,
          result: {
            thread: selected
              ? initial
              : { ...initial, id: other, name: "No context" },
            initialTurnsPage: {
              data: selected ? [last, old] : [],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(ctx);
    const page = await ctx.newPage();
    const suffix = mode === "fixed" ? "&view=session" : "";
    await page.goto(`${origin}/?thread=${id}${suffix}#token=test`);
    const panel = page.locator("#session-work-context");
    const history = page.locator("#history");
    const notify = (method, params) =>
      peer.send(
        JSON.stringify({
          method,
          params: { threadId: id, turnId: last.id, ...params },
        }),
      );
    await panel.waitFor();
    assert(
      !(await panel
        .getByRole("heading", { name: "Plan", exact: true })
        .isVisible()),
    );
    assert.equal(
      await panel.locator("#context-file-turn").textContent(),
      "Turn 1",
    );
    const first = panel.getByRole("link", { name: "src/view.js", exact: true });
    const second = panel.getByRole("link", {
      name: "tests/view.js",
      exact: true,
    });
    await first.waitFor();
    await second.waitFor();
    assert.equal(await first.locator("bdi").first().textContent(), "view.js");
    const box = await panel.boundingBox(),
      hist = await history.boundingBox();
    assert(Math.abs(hist.x + hist.width - box.x) < 2 && hist.width > 630);
    const composer = await page.locator(".composer-area").boundingBox();
    assert(composer.y >= hist.y + hist.height - 2);
    await checkComposerEdges(page);
    notify("turn/plan/updated", { explanation: "Live plan", plan: steps });
    await panel.getByRole("heading", { name: "Plan", exact: true }).waitFor();
    assert.equal(
      await panel
        .getByRole("progressbar", { name: "Plan" })
        .getAttribute("aria-valuetext"),
      "1 of 3 steps complete",
    );
    assert.deepEqual(
      await panel
        .locator(".plan-steps li")
        .evaluateAll((rows) =>
          rows.map((row) => [
            row.dataset.status,
            row.querySelector(".sr-only").textContent.trim(),
          ]),
        ),
      [
        ["completed", "Completed."],
        ["inProgress", "In progress."],
        ["pending", "Pending."],
      ],
    );
    notify("item/completed", {
      item: {
        type: "fileChange",
        id: "edit-2",
        status: "completed",
        changes: [file("/project/lib/new file.js")],
      },
    });
    const current = panel.getByRole("link", {
      name: "lib/new file.js",
      exact: true,
    });
    await current.waitFor();
    assert.equal(await first.count(), 0);
    assert.equal(
      await panel.locator("#context-file-turn").textContent(),
      "Turn 2",
    );
    await current.focus();
    await page.evaluate(() => {
      window.contextLink = document.activeElement;
      window.contextChanges = 0;
      const observer = new MutationObserver(
        (m) => (window.contextChanges += m.length),
      );
      observer.observe(document.getElementById("session-work-context"), {
        subtree: true,
        attributes: true,
        childList: true,
        characterData: true,
      });
    });
    const before = seen.filter((m) =>
      ["thread/turns/list", "thread/items/list"].includes(m),
    ).length;
    for (let i = 0; i < 5; i++)
      notify("item/agentMessage/delta", {
        itemId: "reply",
        delta: " More text.",
      });
    await page.waitForFunction(() =>
      document
        .querySelector('[data-item-id="reply"]')
        .textContent.includes("More text."),
    );
    assert.equal(
      await page.evaluate(
        () =>
          document.activeElement === window.contextLink &&
          window.contextChanges === 0,
      ),
      true,
    );
    assert.equal(
      seen.filter((m) => ["thread/turns/list", "thread/items/list"].includes(m))
        .length,
      before,
    );
    assert.equal(
      new URL(await current.getAttribute("href"), origin).searchParams.get(
        "file",
      ),
      "/project/lib/new file.js",
    );
    await panel
      .getByRole("link", {
        name: "View changes for lib/new file.js",
        exact: true,
      })
      .press("Enter");
    await page.locator("#diff-panel[open] .diff-file").waitFor();
    const url = new URL(page.url());
    assert.equal(url.searchParams.get("thread"), id);
    assert.equal(url.searchParams.get("turn"), "t2");
    assert.equal(url.searchParams.get("scope"), "turn");
    assert.equal(url.searchParams.get("diff"), "lib/new file.js");
    await page.locator("#diff-close").click();
    assert(await current.isVisible());
    if (mode === "catalog") {
      await page.locator("#session-divider").focus();
      await page.keyboard.press("End");
      await page.waitForFunction(
        () =>
          !document.getElementById("session-work-context").getClientRects()
            .length,
      );
      await page.keyboard.press("Home");
      await panel.waitFor();
      await checkComposerEdges(page);
    }
    await page.setViewportSize({ width: 850, height: 800 });
    await panel.waitFor({ state: "hidden" });
    const narrow = await history.boundingBox(),
      body = await page.locator(".conversation-body").boundingBox();
    assert(Math.abs(narrow.width - body.width) < 1);
    if (mode === "fixed") await checkComposerEdges(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.waitFor({ state: "hidden" });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.setViewportSize({ width: 1440, height: 860 });
    await panel.waitFor();
    await checkComposerEdges(page);
    notify("turn/started", {
      turn: { id: "t3", status: "inProgress", items: [] },
    });
    await page.locator("#context-plan").waitFor({ state: "hidden" });
    assert.equal(
      await panel.locator("#context-file-turn").textContent(),
      "Turn 2",
    );
    if (mode === "catalog") {
      await page.locator(`[data-thread-id="${other}"]`).first().click();
      await page
        .getByRole("heading", { name: "No context", exact: true })
        .first()
        .waitFor();
      await panel.waitFor({ state: "hidden" });
      const body = await page.locator(".conversation-body").boundingBox();
      assert(Math.abs((await history.boundingBox()).width - body.width) < 1);
    }
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const browser = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      await test(browser, "fixed");
      await test(browser, "catalog");
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

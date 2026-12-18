// The desktop sidebar reserves its width while the selected session’s history loads.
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
        "Reviewing the updated content. ".repeat(220) +
        "\n\nInventory checkpoint.\n\n" +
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
    let peer, holdResume = true, waiting;
    const releaseResume = () => {
      assert(waiting, "expected a held session history");
      const send = waiting;
      waiting = undefined;
      send();
    };
    const bounds = () => page.evaluate(() => window.sidebarBounds());
    const stableThrough = async (expected, action) => {
      await page.evaluate(() => {
        window.sidebarFrames = [];
        const sample = () => {
          window.sidebarFrames.push(window.sidebarBounds());
          window.sidebarFrame = requestAnimationFrame(sample);
        };
        sample();
      });
      try {
        await action();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const frames = await page.evaluate(() => window.sidebarFrames);
        frames.forEach((frame) => sameBounds(expected, frame));
      } finally {
        await page.evaluate(() => cancelAnimationFrame(window.sidebarFrame));
      }
    };
    const sameBounds = (before, after) =>
      assert(before.every((x, index) => Math.abs(x - after[index]) <= 1),
        `conversation bounds changed from ${before} to ${after}`);

    const seen = [];
    let preferences = {
      colorScheme: "system",
      palette: "github",
      activityGroups: "auto",
      sessionListWidth: 490,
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
      const send = () => socket.send(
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
      if (holdResume) {
        waiting = send;
        holdResume = false;
      } else send();
      return true;
    })(ctx);
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.sidebarBounds = () => ["#history", "#messages", "#composer"].flatMap((selector) => {
        const { left, right } = document.querySelector(selector).getBoundingClientRect();
        return [left, right];
      });
    });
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
    await history.waitFor();
    await page.getByText("Opening conversation…", { exact: true }).waitFor();
    const initialBounds = await bounds();
    releaseResume();
    await panel.locator("#context-files").waitFor();
    sameBounds(initialBounds, await bounds());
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
    const maximize = page.getByRole("button", { name: "Maximize conversation", exact: true });
    const restore = page.getByRole("button", { name: "Restore conversation layout", exact: true });
    if (mode === "catalog") {
      assert(await maximize.isVisible(), "The split view offers Maximize conversation");
      const url = page.url();
      const resumes = seen.filter((name) => name === "thread/resume").length;
      const draft = page.locator("#message");
      await draft.fill("Check this passage");
      const passage = page.getByText("Inventory checkpoint.", { exact: true });
      await passage.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.locator("#jump").waitFor();
      const top = await passage.evaluate((node) =>
        node.getBoundingClientRect().top - node.closest("#history").getBoundingClientRect().top);
      const checkPassage = async () => {
        await page.waitForFunction(({ node, top }) => {
          const box = node.getBoundingClientRect();
          return Math.abs(box.top - node.closest("#history").getBoundingClientRect().top - top) <= box.height;
        }, { node: await passage.elementHandle(), top }, { timeout: 3_000 });
      };
      await maximize.press("Enter");
      await restore.waitFor();
      assert(await page.locator("#catalog").isHidden());
      assert(await page.locator("#session-divider").isHidden());
      assert(await panel.isHidden());
      const full = await history.boundingBox();
      assert(Math.abs(full.width - (await page.locator("#workspace").boundingBox()).width) <= 2);
      await checkComposerEdges(page);
      await checkPassage();
      await restore.press("Space");
      await maximize.waitFor();
      assert(await page.locator("#session-divider").isVisible());
      assert.equal(Math.round((await page.locator("#catalog").boundingBox()).width), 490);
      assert(await panel.isVisible());
      sameBounds(initialBounds, await bounds());
      await checkPassage();
      assert.equal(await draft.inputValue(), "Check this passage");
      assert.equal(page.url(), url);
      assert.equal(seen.filter((name) => name === "thread/resume").length, resumes);
    }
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
    await maximize.waitFor({ state: "hidden" });
    assert(await restore.isHidden());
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
      const withContext = await bounds();
      await stableThrough(withContext, async () => {
        holdResume = true;
        await page.locator(`[data-thread-id="${other}"]`).first().click();
        await page.getByText("Opening conversation…", { exact: true }).waitFor();
        sameBounds(withContext, await bounds());
        assert(!(await current.isVisible()));
        releaseResume();
        await page
          .getByRole("heading", { name: "No context", exact: true })
          .first()
          .waitFor();
        await panel.waitFor();
        assert(await panel.getByText("No turns yet.", { exact: true }).isVisible());
        sameBounds(withContext, await bounds());
        await checkComposerEdges(page);
        holdResume = true;
        await page.locator(`[data-thread-id="${id}"]`).first().click();
        await page.getByText("Opening conversation…", { exact: true }).waitFor();
        sameBounds(withContext, await bounds());
        assert(!(await current.isVisible()));
        releaseResume();
        await panel.locator("#context-files").waitFor();
        sameBounds(withContext, await bounds());
      });
      await maximize.click();
      await page.locator("#back").click();
      await page.locator("#conversation").waitFor({ state: "hidden" });
      assert(await page.locator(`.session-row[data-thread-id="${id}"]`).isVisible());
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

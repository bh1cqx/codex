const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000001";
const title =
  "Investigate mismatched cache entries in the regional report and verify the updated reader";
const model = "gpt-5.4-long-context-preview",
  cwd = "/workspace/reports/ingestion/fixtures/regional-cache";
const usage = {
  last: { totalTokens: 18000 },
  total: { totalTokens: 34490 },
  modelContextWindow: 24000,
};
const modes = [
  { id: ":read-only", label: "Read only", disabledReason: null },
  { id: ":workspace", label: "Ask for approval", disabledReason: null },
];
const headerThread = {
  id,
  name: title,
  cwd,
  model,
  path: "/fixture/session.jsonl",
  status: { type: "active", activeFlags: [] },
  historyMode: "paginated",
  canAcceptDirectInput: true,
};
const items = [
  {
    id: "prompt",
    type: "userMessage",
    content: [
      {
        type: "text",
        text: "Review the cache reader and its test coverage before the next batch.",
      },
    ],
  },
  ...["source", "coverage", "fixtures"].map((name, n) => ({
    id: `child-${n}`,
    type: "subAgentActivity",
    kind: n < 2 ? "completed" : "started",
    agentThreadId: `00000000-0000-4000-8000-${String(10 + n).padStart(12, "0")}`,
    agentPath: `/root/${name}`,
    completedAtMs: 100 + n,
  })),
  {
    id: "update",
    type: "agentMessage",
    phase: "commentary",
    text: "The source and coverage checks are in. I’m waiting on the fixture comparison.",
  },
];
function serve(page) {
  return fixture([id], ({ peer, method, id: seq, params }) => {
    let result;
    if (method === "web/preferences/get")
      result = {
        colorScheme: "dark",
        palette: "codex",
        desktopActivityGroups: "collapsed",
        mobileActivityGroups: "collapsed",
      };
    else if (method === "thread/list")
      result = {
        data:
          params.sectionId || params.sourceKinds?.length ? [] : [headerThread],
        nextCursor: null,
      };
    else if (method === "thread/resume" || method === "thread/read")
      result = {
        thread: headerThread,
        model,
        reasoningEffort: "xhigh",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        activePermissionProfile: { id: ":workspace" },
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
        },
        initialTurnsPage: {
          data: [
            { id: "live", startedAt: 1780023420, status: "inProgress", items },
          ],
          nextCursor: null,
        },
      };
    else if (method === "web/threadContext") result = { tokenUsage: usage };
    else if (method === "web/permissionModes/list") result = { modes };
    else return false;
    peer.send(JSON.stringify({ id: seq, result }));
    return true;
  })(page);
}
async function openHeader(browser, width, fixed = false) {
  const phone = width < 700;
  const ctx = await browser.newContext({
    viewport: { width, height: 844 },
    isMobile: phone,
    hasTouch: phone,
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(new Date("2026-05-29T03:01:00Z"));
  await serve(page);
  await page.goto(
    `${origin}/?thread=${id}${fixed ? "&view=session" : ""}#token=test`,
  );
  await page.getByText("2 of 3 agents completed", { exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      document
        .getElementById("session-context")
        .textContent.includes("50% left") &&
      !document.getElementById("session-permissions").disabled,
  );
  await page
    .locator("#turn-state-label")
    .getByText("Working", { exact: true })
    .waitFor();
  return { ctx, page };
}
async function layout(page) {
  return page.evaluate(() => {
    const box = (s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    };
    return {
      app: box(".appbar"),
      nav: box(".conversation-nav"),
      title: box(".conversation-title-row"),
      meta: box(".session-info"),
      children: box("#child-agents"),
      heading: box(".conversation-heading"),
      history: box("#history"),
    };
  });
}
async function verify(browser, width, fixed = false) {
  const { ctx, page } = await openHeader(browser, width, fixed),
    phone = width !== 1280;
  try {
    const toggle = page.getByRole("button", {
        name: "Session details",
        exact: true,
      }),
      info = page.locator(".session-info"),
      first = await layout(page);
    const heading = page.getByRole("heading", { name: title, exact: true });
    await heading.waitFor();
    const act = (n) => (phone ? n.tap() : n.click());
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
    );
    if (phone) {
      assert(
        first.history.top <= 160,
        `History starts ${first.history.top}px down on ${width}px`,
      );
      const titleBox = await heading.boundingBox();
      assert(
        titleBox.y >= first.app.top &&
          titleBox.y + titleBox.height <= first.app.bottom + 1,
        "The title fits in the top app bar",
      );
      assert.equal(await toggle.getAttribute("id"), "session-details-toggle");
      assert.equal(await toggle.getAttribute("aria-controls"), "session-info");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await page.locator("#session-runtime").isVisible(), false);
      const badge = page.locator("#thread-status .pill");
      assert.equal(await badge.innerText(), "Working");
      assert(
        await badge.evaluate((n) => {
          const text = new Range();
          text.selectNodeContents(n);
          return (
            text.getBoundingClientRect().right <=
            n.parentElement.getBoundingClientRect().right + 1
          );
        }),
        "The full working status fits beside the toolbar buttons",
      );
      await act(toggle);
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      const panelId = await toggle.getAttribute("aria-controls");
      assert(await page.locator(`#${panelId}`).isVisible());
      await page
        .locator(`#${panelId}`)
        .getByText(title, { exact: true })
        .waitFor();
    } else {
      assert(!(await toggle.isVisible()));
      assert(first.meta.height > 0);
      assert(
        first.title.top >= first.app.bottom &&
          first.title.bottom <= first.meta.top + 1,
      );
    }
    await info.getByText(cwd, { exact: true }).waitFor();
    const runtime = page.locator("#session-runtime"),
      permissions = page.getByRole("combobox", { name: "Session permissions" });
    await runtime.getByText(model, { exact: true }).waitFor();
    assert.match(await runtime.innerText(), /xhigh effort/);
    assert.match(await runtime.innerText(), /Context 50% left/);
    assert(await permissions.isEnabled());
    assert.equal(await permissions.inputValue(), ":workspace");
    if (phone) {
      for (const control of [runtime, permissions]) {
        const { width, height } = await control.boundingBox();
        assert(
          width >= 44 && height >= 44,
          "Expanded controls remain easy to tap",
        );
      }
    }
    await act(runtime);
    const dialog = page.getByRole("dialog", { name: "Session status" });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /18,000/);
    await page.keyboard.press("Escape");
    if (phone) {
      await toggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert(!(await info.isVisible()));
    }
    const child = page.locator("#child-agents-summary");
    await act(child);
    await page.locator("#child-agent-list li").first().waitFor();
    assert.equal(await page.locator("#child-agent-list li").count(), 3);
    await act(child);
    const pencil = page.getByRole("button", {
      name: "Rename session",
      exact: true,
    });
    await act(pencil);
    await page.getByRole("dialog", { name: "Rename session" }).waitFor();
    await page.keyboard.press("Escape");
    await act(
      page.getByRole("button", { name: "Session actions", exact: true }),
    );
    await page.getByRole("menuitem", { name: "Rename", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    if (phone && !fixed) {
      for (const name of [
        "Switch sessions",
        "Preferences",
        "Find a prompt in this session",
        "Full diff",
      ]) {
        await act(page.getByRole("button", { name, exact: true }));
        await page.locator("dialog[open]").waitFor();
        await page.keyboard.press("Escape");
      }
      await act(
        page.getByRole("button", { name: "Side conversations", exact: true }),
      );
      await page.locator("#side-chooser").waitFor();
      await act(page.getByRole("button", { name: "Close side conversations" }));
      const targets = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            ".appbar button, #conversation header button, #child-agents-summary",
          ),
        ]
          .filter((n) => n.checkVisibility())
          .map((n) => {
            const r = n.getBoundingClientRect();
            return [n.id, r.x, r.y, r.width, r.height, innerWidth, r.right];
          }),
      );
      for (const [name, x, y, w, h, viewport, right] of targets)
        assert(
          w >= 44 && h >= 44 && x >= 0 && y >= 0 && right <= viewport + 1,
          `${name} touch target ${w}×${h} at ${x},${y} in ${viewport}px`,
        );
      if (width === 390) {
        await page.setViewportSize({ width: 761, height: 844 });
        await runtime.waitFor();
        assert(!(await toggle.isVisible()));
        await page.setViewportSize({ width: 760, height: 844 });
        await toggle.waitFor();
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      }
    }
    if (fixed) {
      assert(
        !(await page
          .getByRole("button", { name: "Switch sessions", exact: true })
          .isVisible()),
      );
      return;
    }
    await act(page.getByRole("button", { name: "Sessions", exact: true }));
    await page
      .getByRole("heading", { name: "Agent sessions", exact: true })
      .waitFor();
    assert(
      await page
        .getByRole("button", { name: "Preferences", exact: true })
        .isVisible(),
    );
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const w of [320, 390, 430, 1280]) await verify(b, w);
      await verify(b, 320, true);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { openHeader, layout };

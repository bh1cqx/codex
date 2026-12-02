// Run with Playwright installed and CHROMIUM_EXECUTABLE_PATH set for a custom browser.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const assets = path.resolve(__dirname, "../../src/agents_web");
function mockDaemon() {
  const status = [
    "active",
    "active",
    "active",
    "idle",
    "notLoaded",
    "systemError",
  ];
  const threads = status.map((type, i) => ({
    id: `thread-${i}`,
    name: `Session ${i}`,
    cwd: `/project/${i % 2}`,
    model: "example",
    updatedAt: 100 - i,
    status: {
      type,
      activeFlags:
        i === 1 ? ["waitingOnApproval"] : i === 2 ? ["waitingOnUserInput"] : [],
    },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const thoughts = ["**Read the code**", "**Check the cases**"];
  const items = [
    {
      id: "u",
      type: "userMessage",
      content: [{ type: "text", text: "Show the results." }],
    },
    ...thoughts.map((text, i) => ({
      id: `r${i}`,
      type: "reasoning",
      summary: [text],
      content: [],
    })),
    {
      id: "c",
      type: "commandExecution",
      command: "rg results",
      status: "failed",
      cwd: "/project",
      exitCode: 2,
      durationMs: 1200,
      aggregatedOutput: "No such file",
    },
    {
      id: "r2",
      type: "reasoning",
      summary: [],
      content: ["Try the other file."],
    },
    {
      id: "f",
      type: "fileChange",
      changes: [
        {
          path: "result.txt",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    },
    {
      id: "a",
      type: "agentMessage",
      text: "## Results\n\n**Verified**\n\n[Docs](https://example.org) and [unsafe](javascript:alert)\n\n<script>danger()</script>",
    },
  ];
  const turn = { id: "turn", status: "inProgress", items };
  window.WebSocket = class extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      window.peer = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    deliver(value) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    }
    close() {
      this.readyState = 3;
    }
    send(input) {
      const { id, method, params } = JSON.parse(input);
      if (id == null || !method) return;
      const thread = threads.find((t) => t.id === params?.threadId);
      let result = {};
      if (method === "thread/list")
        result = {
          data: params.sourceKinds?.length || params.sectionId ? [] : threads,
          nextCursor: null,
        };
      if (method === "thread/read") result = { thread };
      if (method === "thread/loaded/list" || method === "skills/list")
        result = { data: [], nextCursor: null };
      if (method === "thread/turns/list")
        result = { data: [turn], nextCursor: null };
      if (method === "thread/items/list")
        result = {
          data: items.toReversed().map((item) => ({ item })),
          nextCursor: null,
        };
      if (method === "thread/resume")
        result = {
          thread,
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      queueMicrotask(() => this.deliver({ id, result }));
    }
  };
}
async function verify(browser, width, colorScheme) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    colorScheme,
    hasTouch: width < 600,
    isMobile: width < 600,
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("http://127.0.0.1:3001/**", (route) => {
      const file =
        new URL(route.request().url()).pathname.slice(1) || "index.html";
      const ext = path.extname(file);
      if (![".css", ".js", ".html"].includes(ext)) return route.abort();
      return route.fulfill({
        body: fs.readFileSync(path.join(assets, file)),
        contentType: {
          ".css": "text/css",
          ".js": "application/javascript",
          ".html": "text/html",
        }[ext],
      });
    });
    await page.addInitScript(mockDaemon);
    await page.goto("http://127.0.0.1:3001/#token=example");
    const rows = page.locator("#session-list .session-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 6);
    const colors = await rows
      .locator(".pill")
      .evaluateAll((pills) =>
        pills.map((pill) => ({
          status: pill.dataset.status,
          fg: getComputedStyle(pill).color,
          bg: getComputedStyle(pill).backgroundColor,
        })),
      );
    assert.deepEqual(colors.map((c) => c.status).sort(), [
      "approval",
      "error",
      "idle",
      "input",
      "saved",
      "working",
    ]);
    assert.equal(new Set(colors.map((c) => c.fg)).size, 6);
    for (const { status, fg, bg } of colors) {
      const lum = (rgb) =>
        rgb
          .match(/\d+/g)
          .slice(0, 3)
          .map((v) => v / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((v, n, i) => v + n * [0.2126, 0.7152, 0.0722][i], 0);
      const a = lum(fg),
        b = lum(bg);
      assert.ok(
        (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5,
        `${status} contrast in ${colorScheme}`,
      );
    }
    for (const [filter, count] of [
      ["attention", 3],
      ["idle", 1],
      ["saved", 1],
      ["all", 6],
    ]) {
      await page.locator(`[data-filter=${filter}]`).click();
      await page.waitForFunction(
        (n) => document.querySelectorAll(".session-row").length === n,
        count,
      );
    }
    await page.getByLabel("Group sessions").selectOption("project");
    await page.locator(".group-row").first().waitFor();
    assert.equal(await page.locator(".group-row").count(), 2);
    await rows.first().click();
    const reasoning = page.locator(
      '#messages details[data-item-type="reasoning"]',
    );
    await reasoning.first().waitFor();
    assert.equal(await reasoning.count(), 2);
    assert.equal(await reasoning.first().getAttribute("open"), null);
    assert.match(
      await reasoning.first().textContent(),
      /Check the cases.*2 steps/,
    );
    await reasoning.first().locator("summary").focus();
    await page.keyboard.press("Enter");
    await reasoning.first().getByText("Read the code").waitFor();
    await page.evaluate(() =>
      peer.deliver({
        method: "item/reasoning/summaryTextDelta",
        params: {
          threadId: "thread-0",
          turnId: "turn",
          itemId: "r1",
          summaryIndex: 0,
          delta: " now",
        },
      }),
    );
    await page.waitForFunction(() =>
      document
        .querySelector('details[data-item-id="r0"][open] .thought')
        ?.textContent.includes("now"),
    );
    assert.ok(
      await reasoning
        .first()
        .locator("summary")
        .evaluate((node) => document.activeElement === node),
    );
    const command = page.locator('[data-item-id="c"]');
    assert.match(await command.textContent(), /Exit 2 · 1.2 s/);
    await command.locator("summary").click();
    await command.getByText("No such file", { exact: true }).waitFor();
    const file = page.locator('[data-item-id="f"]');
    await file.locator("summary").click();
    assert.equal(
      await file.locator("pre.diff").textContent(),
      "@@ -1 +1 @@\n-old\n+new\n",
    );
    assert.equal(await file.locator(".added").textContent(), "+new\n");
    const answer = page.locator('[data-item-id="a"]');
    assert.equal(
      await answer.getByRole("heading", { name: "Results" }).count(),
      1,
    );
    assert.equal(await answer.getByRole("link").count(), 1);
    assert.equal(await answer.locator("script").count(), 0);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    await verify(browser, 1280, "light");
    await verify(browser, 360, "dark");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

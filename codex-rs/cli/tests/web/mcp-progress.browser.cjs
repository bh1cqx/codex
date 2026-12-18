const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const otherThreadId = "00000000-0000-4000-8000-000000000002";
const turnId = "reports";
const call = (id) => ({
  type: "mcpToolCall",
  id,
  server: "reports",
  tool: "read",
  arguments: { report: id },
  status: "inProgress",
});

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const morning = call("morning");
    const evening = call("evening");
    let peer;
    await fixture([threadId], (rpc) => {
      if (rpc.method !== "thread/resume") return false;
      peer = rpc.peer;
      peer.send(JSON.stringify({
        id: rpc.id,
        result: {
          thread: { id: threadId, name: "Reports", status: { type: "active" } },
          initialTurnsPage: {
            data: [{ id: turnId, status: "inProgress", items: [morning] }],
            nextCursor: null,
          },
        },
      }));
      return true;
    })(page);
    const send = (method, params) =>
      peer.send(JSON.stringify({ method, params: { threadId, ...params } }));
    const progress = (item, message, scope = {}) =>
      send("item/mcpToolCall/progress", { turnId, itemId: item.id, message, ...scope });
    const card = (item) => page.locator(`#messages .tool[data-item-id="${item.id}"]`);
    const first = card(morning);
    const second = card(evening);
    const firstSummary = first.locator("summary");
    const secondSummary = second.locator("summary");
    const group = page.locator("#messages .activity-group");
    const preview = group.locator(".activity-latest");
    const open = async (details) => {
      if (await details.evaluate((el) => el.open)) return;
      const toggle = details.locator(":scope > summary");
      if (touch) await toggle.tap();
      else await toggle.click();
    };

    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await expect(firstSummary).toContainText("Running");
    const original = await first.locator(".tool-content pre").evaluateHandle((input) => ({
      card: input.closest("details"),
      input,
    }));
    progress(evening, "Before the call started");
    progress(morning, "Queued for a reader");
    await expect(firstSummary).toContainText("Queued for a reader");
    await expect(second).toHaveCount(0);
    const literal = "Reading <draft> & checking totals";
    progress(morning, literal);
    await expect(firstSummary).toContainText(literal);
    await expect(first).not.toContainText("Queued for a reader");
    assert(await first.evaluate((card, before) =>
      card === before.card && card.querySelector(".tool-content pre") === before.input,
    original), "Updating progress replaced the tool card or its input");

    send("item/started", { turnId, startedAtMs: 2000, item: evening });
    await expect(secondSummary).toContainText("Running");
    await expect(secondSummary).not.toContainText("Before the call started");
    progress(evening, "Reading the evening report");
    await expect(preview).toContainText("Reading the evening report");
    await expect(firstSummary).toContainText(literal);
    await expect(secondSummary).not.toContainText(literal);
    progress(evening, "Other session update", { threadId: otherThreadId });
    progress(evening, "Other turn update", { turnId: "other-turn" });
    progress(morning, "Adding the morning totals");
    await expect(firstSummary).toContainText("Adding the morning totals");
    await expect(preview).toContainText("Adding the morning totals");
    await expect(secondSummary).toContainText("Reading the evening report");
    await expect(page.locator("#messages")).not.toContainText(/Other session update|Other turn update/);

    const result = "The evening report has 10 entries.";
    send("item/completed", {
      turnId,
      completedAtMs: 3000,
      item: {
        ...evening,
        status: "completed",
        result: { content: [{ type: "text", text: result }] },
      },
    });
    await expect(secondSummary).toContainText("Done");
    progress(evening, "Late evening update");
    progress(morning, "Reading the final page");
    await expect(firstSummary).toContainText("Reading the final page");
    await open(second);
    await expect(second.getByText(result, { exact: true })).toBeVisible();
    await expect(second).not.toContainText(/Reading the evening report|Late evening update/);

    send("turn/completed", { turn: { id: turnId, status: "interrupted", items: [] } });
    await expect(page.locator("#messages .tool[data-live]")).toHaveCount(0);
    await open(group);
    await open(first);
    await expect(first.getByText("Input", { exact: true })).toBeVisible();
    await expect(first).not.toContainText("Reading the final page");
    await expect(preview).not.toContainText("Reading the final page");
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

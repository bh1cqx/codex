const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width, touch) {
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const rows = [
    [1, null, "Report team"],
    [2, 1, "Review"],
    [3, 1, "Finished tasks"],
    [4, 2, "Sources"],
    [5, 4, "Citations"],
    [6, 2, "Documents"],
    [7, 3, "Archive"],
    [8, null, "Other work"],
    [9, 8, "Budget"],
  ].map(([n, parent, name]) => ({
    id: id(n),
    name,
    cwd: "/project",
    historyMode: "legacy",
    status: { type: "idle" },
    updatedAt: 100 - n,
    canAcceptDirectInput: !parent || n === 5,
    ...(parent
      ? {
          threadSource: "subagent",
          parentThreadId: id(parent),
          source: {
            subAgent: {
              thread_spawn: {
                parent_thread_id: id(parent),
                agent_path: "/root/" + name.toLowerCase().replaceAll(" ", "_"),
              },
            },
          },
        }
      : { source: "cli" }),
  }));
  const changes = [],
    errors = [];
  let peer;
  const entry = (n) => page.locator("#session-entry-" + id(n));
  const toggle = (n) =>
    page.locator(
      'button[aria-controls="session-agent-children-' +
        id(n) +
        '"].agent-branch-toggle',
    );
  const action = (n) =>
    toggle(n).locator("xpath=..").locator(":scope > .agent-waiting-open");
  const row = (n) => entry(n).locator(":scope > .session-face > .session-row");
  const click = (n) => (touch ? n.tap() : n.click());
  const status = (n, flag) =>
    peer.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: {
          threadId: id(n),
          status: flag
            ? { type: "active", activeFlags: [flag] }
            : { type: "idle" },
        },
      }),
    );
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await fixture([], (request) => {
      peer = request.peer;
      const { id: call, method, params } = request;
      const send = (result) => peer.send(JSON.stringify({ id: call, result }));
      if (method === "thread/list")
        send({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : rows,
          nextCursor: null,
        });
      else if (method === "thread/turns/list")
        send({
          data: [
            {
              id: "turn-" + params.threadId,
              status: "completed",
              startedAt: 1,
              completedAt: 2,
              items: [],
            },
          ],
          nextCursor: null,
        });
      else {
        if (
          [
            "thread/resume",
            "thread/start",
            "thread/fork",
            "web/thread/revert",
            "turn/start",
            "turn/steer",
            "thread/queue/add",
            "thread/settings/update",
          ].includes(method)
        )
          changes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(action(1)).toHaveCount(0);
    status(5, "waitingOnUserInput");
    status(6, "waitingOnApproval");
    status(9, "waitingOnApproval");
    await expect(toggle(1).locator(".agent-nested-wait")).toHaveText(
      "1 nested agent needs input · 1 nested agent awaiting approval",
    );
    await expect(
      toggle(1).locator(".agent-branch-label > span").first(),
    ).toHaveText("2 of 2 agents completed");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(action(1)).toHaveAccessibleName(
      "Show 2 waiting agents in Report team",
    );
    assert.equal(await entry(5).count(), 0);
    const bounds = await action(1).boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    if (touch) assert(bounds.height >= 44);
    await click(action(1));
    for (const n of [1, 2, 4])
      await expect(toggle(n)).toHaveAttribute("aria-expanded", "true");
    for (const n of [3, 8])
      await expect(toggle(n)).toHaveAttribute("aria-expanded", "false");
    await expect(row(5)).toBeVisible();
    await expect(row(6)).toBeVisible();
    const first = entry(1)
      .locator(
        '.session-row[data-thread-id="' +
          id(5) +
          '"], .session-row[data-thread-id="' +
          id(6) +
          '"]',
      )
      .first();
    await expect(first).toBeFocused();
    await expect(row(6).locator(".pill")).toHaveText("Approval");
    await click(toggle(1));
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    // A changed set of waiting agents invalidates a keyboard activation in progress.
    await action(1).focus();
    await page.keyboard.down("Enter");
    status(5, null);
    await expect(action(1)).toHaveAccessibleName(
      "Show waiting agent in Report team",
    );
    await page.keyboard.up("Enter");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await click(action(1));
    await expect(row(6)).toBeFocused();
    await click(toggle(1));
    await action(1).focus();
    status(6, null);
    await expect(action(1)).toHaveCount(0);
    await expect(toggle(1)).toBeFocused();
    await expect(toggle(1).locator(".agent-nested-wait")).toBeHidden();
    status(5, "waitingOnUserInput");
    status(6, "waitingOnApproval");
    const filter = page.locator("#query");
    await filter.fill("Citations");
    await expect(action(1)).toHaveAccessibleName(
      "Show waiting agent in Report team",
    );
    await expect(toggle(1).locator(".agent-nested-wait")).toHaveText(
      "1 nested agent needs input",
    );
    await click(toggle(1));
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await click(action(1));
    await expect(row(5)).toBeFocused();
    await expect(row(6)).toHaveCount(0);
    await filter.fill("Report team");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(action(1)).toHaveAccessibleName(
      "Show 2 waiting agents in Report team",
    );
    await click(action(1));
    await expect(row(5)).toBeVisible();
    await expect(row(6)).toBeVisible();
    await filter.fill("");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    assert.deepEqual(changes, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const [width, touch] of [
      [1240, false],
      [390, true],
      [320, true],
    ])
      await verify(browser, width, touch);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

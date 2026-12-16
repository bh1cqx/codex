const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  const [saved, failed, ordinary] = [1, 2, 3].map(
    (i) => "00000000-0000-4000-8000-00000000000" + i,
  );
  const sessions = [saved, failed, ordinary].map((id, i) => ({
    id,
    name: ["Saved report", "Blocked report", "Timed-out report"][i],
    cwd: "/project",
    historyMode: "paginated",
    status: { type: "idle" },
    updatedAt: 20 - i,
  }));
  const old = {
    id: "first-report",
    status: "completed",
    startedAt: 10,
    items: [
      {
        id: "old-prompt",
        type: "userMessage",
        content: [{ type: "text", text: "Earlier report" }],
      },
    ],
  };
  const stop = {
    id: "failed-report",
    status: "failed",
    startedAt: 15,
    error: {
      message: JSON.stringify({
        error: {
          code: "conversation_blocked",
          message: "This conversation cannot be continued",
          param: "input",
        },
      }),
      additionalDetails: "Review the saved report.",
    },
    items: [
      {
        id: "failed-prompt",
        type: "userMessage",
        content: [{ type: "text", text: "Inspect this report" }],
      },
    ],
  };
  const timeout = {
    ...stop,
    id: "delayed-report",
    error: { message: "The report timed out." },
  };
  const changes = [],
    opens = [];
  let hold = false,
    removed = false,
    release;
  const click = (node) => (touch ? node.tap() : node.click());
  const row = (id) => page.locator("#session-entry-" + id);
  const menu = page.getByRole("menuitem", {
    name: "Review failed turn…",
    exact: true,
  });
  try {
    await fixture([], ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const session = sessions.find((s) => s.id === params?.threadId);
      const turns =
        session?.id === failed
          ? removed
            ? [old]
            : [stop, old]
          : session?.id === ordinary
            ? [timeout, old]
            : [old];
      if (method === "initialize") send({ userAgent: "fixture/0.178.0" });
      else if (method === "thread/list")
        send({
          data:
            params.sectionId || params.archived || params.sourceKinds?.length
              ? []
              : sessions,
          nextCursor: null,
        });
      else if (method === "web/catalog/latestTurnPreview")
        peer.send(
          JSON.stringify({
            id,
            error: { code: -32601, message: "Unavailable" },
          }),
        );
      else if (method === "thread/turns/list" && session)
        send({ data: turns, nextCursor: null });
      else if (method === "thread/items/list" && session) {
        const turn = turns.find((t) => t.id === params.turnId);
        send({
          data: (turn?.items ?? []).map((item) => ({ item, turnId: turn.id })),
          nextCursor: null,
        });
      } else if (method === "thread/resume" && session) {
        opens.push(session.id);
        const reply = () =>
          send({
            thread: session,
            initialTurnsPage: { data: turns, nextCursor: null },
          });
        if (hold && session.id === failed) {
          hold = false;
          release = reply;
        } else reply();
      } else if (method === "thread/read" && session) send({ thread: session });
      else {
        if (
          [
            "thread/fork",
            "thread/start",
            "thread/rollback",
            "web/thread/revert",
            "turn/start",
            "turn/steer",
          ].includes(method)
        )
          changes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(row(failed)).toContainText("Last turn failed");
    await click(row(saved).locator(".row-more"));
    await expect(menu).toHaveCount(0);
    await page.keyboard.press("Escape");
    await click(row(saved).locator(".session-row"));
    await page.locator("#message").fill("Unsent report notes");
    if (touch) await click(page.locator("#back"));
    await click(row(failed).locator(".row-more"));
    await expect(menu).toHaveAttribute("aria-haspopup", "dialog");
    await click(menu);
    const dialog = page.getByRole("dialog", {
      name: "Recover blocked conversation",
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("First turn to exclude")).toHaveValue(
      stop.id,
    );
    await expect(dialog.locator(".recovery-preview")).toContainText(
      "Inspect this report",
    );
    await expect(dialog).toContainText("input");
    await dialog.getByLabel("First turn to exclude").selectOption(old.id);
    await expect(dialog.locator(".recovery-preview")).toContainText(
      "Earlier report",
    );
    await click(dialog.getByRole("button", { name: "Cancel" }));
    if (touch) await click(page.locator("#back"));
    await click(row(saved).locator(".session-row"));
    await expect(page.locator("#message")).toHaveValue("Unsent report notes");
    if (touch) await click(page.locator("#back"));
    await click(row(ordinary).locator(".row-more"));
    await click(
      page.getByRole("menuitem", { name: "Preview session", exact: true }),
    );
    const preview = page.locator("#catalog-preview");
    await click(
      preview.getByRole("button", { name: "Review failed turn…", exact: true }),
    );
    await expect(preview).toBeHidden();
    const generic = page.getByRole("dialog", {
      name: "Review recovery points",
      exact: true,
    });
    const boundary = generic.getByLabel("First turn to exclude");
    await expect(boundary).toHaveValue(timeout.id);
    await expect(boundary.locator("option:checked")).toContainText(
      "Failed here",
    );
    await expect(generic).not.toContainText("conversation_blocked");
    await click(generic.getByRole("button", { name: "Cancel" }));
    if (!touch) {
      await click(row(saved).locator(".session-row"));
      await expect(page.locator("#message")).toHaveValue("Unsent report notes");
      hold = true;
      await click(row(failed).locator(".row-more"));
      await click(menu);
      await expect.poll(() => typeof release).toBe("function");
      await click(row(saved).locator(".session-row"));
      release();
      await expect(page.locator("#message")).toHaveValue("Unsent report notes");
      await expect(dialog).toBeHidden();
      await click(row(failed).locator(".row-more"));
      removed = true;
      await click(menu);
      await expect(page.locator("#notice")).toContainText(
        "This failed turn is no longer available in the session.",
      );
      await expect(dialog).toBeHidden();
    }
    assert(opens.includes(failed));
    assert.deepEqual(changes, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

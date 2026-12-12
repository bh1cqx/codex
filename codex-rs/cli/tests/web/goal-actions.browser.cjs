const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [threadId, otherId] = [
  "00000000-0000-4000-8000-000000000071",
  "00000000-0000-4000-8000-000000000072",
];
const objective = "Review the release notes.\nUpdate the checklist.";
const goal = (text, status = "active", createdAt = 10) => ({
  threadId,
  objective: text,
  status,
  createdAt,
  updatedAt: createdAt,
  tokensUsed: 200,
  timeUsedSeconds: 5,
  tokenBudget: null,
});

async function check(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  const writes = [];
  const turns = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let current = null,
    socket,
    finishCreate,
    deferCreate = true;
  const acceptedBudget = "9007199254740993",
    rejectedBudget = "9007199254740994";
  await fixture([threadId, otherId], ({ peer, id, method, params }) => {
    socket = peer;
    const reply = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === "web/preferences/get")
      reply({
        colorScheme: "system",
        palette: "github",
        mobileFontSizes: { other: 24 },
      });
    else if (method === "thread/goal/get") {
      reply(
        params.threadId === threadId
          ? { goal: current, canManage: true }
          : { goal: { ...goal("Read-only goal"), threadId: otherId } },
      );
    } else if (method === "web/goal/change") {
      writes.push(params);
      if (params.action === "create") {
        if (params.tokenBudget === rejectedBudget) {
          const message = `goal token budget ${rejectedBudget} exceeds the maximum allowed goal token budget of ${acceptedBudget}`;
          peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
          return true;
        }
        finishCreate = () => {
          current = {
            ...goal(params.objective),
            tokenBudget: params.tokenBudget ?? 20000,
          };
          reply({ goal: current });
        };
        if (!deferCreate) finishCreate();
      } else {
        current =
          params.action === "delete"
            ? null
            : {
                ...current,
                status: params.action === "pause" ? "paused" : "active",
              };
        reply({ goal: current });
      }
    } else {
      if (method === "turn/start" || method === "turn/steer")
        turns.push(method);
      return false;
    }
    return true;
  })(page);
  const notify = (g) => {
    current = g;
    socket.send(
      JSON.stringify({
        method: "thread/goal/updated",
        params: { threadId, goal: g },
      }),
    );
  };
  const hit = (locator) => (mobile ? locator.tap() : locator.click());
  const actions = page.getByRole("button", {
    name: "Session actions",
    exact: true,
  });
  const dialog = page.locator("#dialog");
  const panel = page.locator("#session-goal");
  const submit = (name) => dialog.getByRole("button", { name, exact: true });
  const menuGoal = () =>
    page.locator('#thread-actions-menu [data-action="goal"]');
  const create = async () => {
    await hit(actions);
    await hit(menuGoal());
  };
  const status = (name) =>
    panel.locator("#goal-status").getByText(name, { exact: true }).waitFor();
  try {
    await page.goto(origin + "/#token=test");
    await hit(page.locator(`.session-row[data-thread-id="${threadId}"]`));
    await create();
    const field = dialog.getByLabel("Objective");
    const budget = dialog.getByRole("textbox", { name: /^Token budget/i });
    assert(
      await budget.isVisible(),
      "Create goal should offer an optional token budget",
    );
    assert.equal(await budget.inputValue(), "");
    assert.equal(
      await field.evaluate((e) => e === document.activeElement),
      true,
    );
    assert(await submit("Create goal").isDisabled());
    await field.fill("   ");
    assert(await submit("Create goal").isDisabled());
    await hit(submit("Cancel"));
    assert.equal(writes.length, 0);
    await create();
    await field.fill("x".repeat(4001));
    await hit(submit("Create goal"));
    await dialog.getByRole("alert").getByText(/4,000/).waitFor();
    assert.equal(writes.length, 0);
    await field.fill(objective);
    await hit(submit("Create goal"));
    assert(await submit("Create goal").isDisabled());
    assert.deepEqual(writes, [{ threadId, action: "create", objective }]);
    finishCreate();
    await status("Active");
    await panel.locator("#goal-objective").waitFor();
    assert.equal(await panel.locator("#goal-objective").innerText(), objective);
    assert((await panel.locator("#goal-usage").innerText()).includes("20,000"));
    const pause = panel.getByRole("button", {
      name: "Pause goal",
      exact: true,
    });
    const resume = panel.getByRole("button", {
      name: "Resume goal",
      exact: true,
    });
    const remove = panel.locator("#goal-delete");
    await pause.waitFor();
    if (mobile) {
      assert((await pause.boundingBox()).height >= 44);
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    await hit(pause);
    await status("Paused");
    await hit(resume);
    await status("Active");
    await hit(remove);
    await dialog
      .locator("blockquote")
      .getByText(objective, { exact: true })
      .waitFor();
    assert(
      await submit("Cancel").evaluate((e) => e === document.activeElement),
    );
    await hit(submit("Cancel"));
    assert.deepEqual(
      writes.map((r) => r.action),
      ["create", "pause", "resume"],
    );
    await hit(remove);
    notify(goal("A different objective", "blocked", 20));
    await dialog.getByRole("alert").waitFor();
    assert(await submit("Delete goal").isDisabled());
    await hit(submit("Cancel"));
    await status("Blocked");
    await resume.waitFor();
    const draft = page.locator("#message");
    await draft.fill("/goal resume");
    await hit(page.locator("#send"));
    await status("Active");
    assert.equal(writes.at(-1).expected.objective, "A different objective");

    // Deliver a replacement through the socket, then click the old button before the next paint.
    const count = writes.length;
    await page.evaluate(() => {
      const dispatch = WebSocket.prototype.dispatchEvent;
      WebSocket.prototype.dispatchEvent = function (event) {
        const delivered = dispatch.call(this, event);
        if (
          event.type === "message" &&
          JSON.parse(event.data).method === "thread/goal/updated"
        ) {
          WebSocket.prototype.dispatchEvent = dispatch;
          window.goalAtClick =
            document.querySelector("#goal-objective").textContent;
          document.querySelector("#goal-toggle").click();
        }
        return delivered;
      };
    });
    const replacement = "New objective before paint";
    notify(goal(replacement, "active", 21));
    await panel.getByText(replacement, { exact: true }).last().waitFor();
    assert.equal(
      await page.evaluate(() => window.goalAtClick),
      "A different objective",
    );
    assert.equal(writes.length, count);
    assert.equal(current.status, "active");
    await hit(page.getByRole("button", { name: "Dismiss notice" }));
    await hit(pause);
    await status("Paused");
    assert.equal(writes.at(-1).expected.objective, replacement);
    notify(goal(replacement, "complete", 21));
    await status("Complete");
    assert(await panel.locator("#goal-toggle").isHidden());
    await hit(actions);
    assert.equal(await menuGoal().innerText(), "Manage goal");
    await hit(menuGoal());
    await hit(remove);
    await hit(submit("Delete goal"));
    await panel.waitFor({ state: "hidden" });
    assert.equal(writes.at(-1).action, "delete");
    assert.equal(writes.at(-1).expected.status, "complete");
    assert(await actions.evaluate((e) => e === document.activeElement));
    await create();
    await field.fill(objective);
    const createBudget = submit("Create goal");
    const beforeBudget = writes.length;
    for (const invalid of [
      "0",
      "-1",
      "1.25",
      "1e3",
      "abc",
      "9223372036854775808",
    ]) {
      await budget.fill(invalid);
      if (!(await createBudget.isDisabled())) await hit(createBudget);
      assert.equal(
        writes.length,
        beforeBudget,
        `Invalid budget ${invalid} reached the daemon`,
      );
      assert.equal(await field.inputValue(), objective);
    }
    await budget.fill(rejectedBudget);
    await hit(createBudget);
    await dialog
      .getByRole("alert")
      .getByText(/exceeds the maximum allowed/)
      .waitFor();
    if (mobile) {
      for (const height of [760, 568]) {
        await page.setViewportSize({ width: 320, height });
        const buttons = dialog.locator("#dialog-actions button");
        assert(
          await buttons.evaluateAll((items) =>
            items.every((button) => {
              const b = button.getBoundingClientRect();
              return (
                b.height >= 44 &&
                b.bottom <= innerHeight &&
                button.contains(
                  document.elementFromPoint(
                    b.x + b.width / 2,
                    b.y + b.height / 2,
                  ),
                )
              );
            }),
          ),
          "Both goal actions should remain reachable after a budget error",
        );
      }
      await budget.scrollIntoViewIfNeeded();
      await budget.tap();
      assert(await budget.evaluate((n) => n === document.activeElement));
      await page.setViewportSize({ width: 320, height: 760 });
    }
    assert.equal(await budget.inputValue(), rejectedBudget);
    assert.equal(await field.inputValue(), objective);
    await budget.fill("00" + acceptedBudget);
    await hit(createBudget);
    assert(await createBudget.isDisabled());
    assert.deepEqual(
      writes.slice(beforeBudget),
      [rejectedBudget, acceptedBudget].map((tokenBudget) => ({
        threadId,
        action: "create",
        objective,
        tokenBudget,
      })),
    );
    assert(await budget.evaluate((n) => n.readOnly || n.disabled));
    finishCreate();
    await status("Active");
    assert(
      (await panel.locator("#goal-usage").innerText()).includes(
        "9,007,199,254,740,993",
      ),
    );
    await hit(remove);
    await hit(submit("Delete goal"));
    await panel.waitFor({ state: "hidden" });
    const slashCount = writes.length;
    const next = "Check the archived sessions";
    deferCreate = false;
    await draft.fill(`/goal ${next}`);
    await hit(page.locator("#send"));
    await status("Active");
    assert.deepEqual(writes.at(-1), {
      threadId,
      action: "create",
      objective: next,
    });
    await draft.fill("/goal clear");
    await hit(page.locator("#send"));
    await dialog
      .locator("blockquote")
      .getByText(next, { exact: true })
      .waitFor();
    await hit(submit("Cancel"));
    assert.equal(writes.length, slashCount + 1);
    assert.equal(current.objective, next);
    assert(writes.every((r) => r.threadId === threadId));
    assert.deepEqual(turns, []);
    await hit(page.locator("#back"));
    await hit(page.locator(`.session-row[data-thread-id="${otherId}"]`));
    await status("Active");
    await hit(panel.locator("summary"));
    assert(await panel.locator("#goal-controls").isHidden());
    await hit(actions);
    assert(await menuGoal().isHidden());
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
    for (const mobile of [false, true]) await check(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

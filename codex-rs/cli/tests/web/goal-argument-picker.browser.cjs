const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const [main, other] = [1, 2].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const makeGoal = (
  status = "active",
  objective = "Review the release notes.",
  tid = main,
) => ({
  threadId: tid,
  status,
  objective,
  createdAt: 10,
  updatedAt: 12,
  tokensUsed: 35,
  tokenBudget: 600,
  timeUsedSeconds: 3,
});
const frame = (p) =>
  p.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
async function check(browser, phone) {
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 760 },
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(5500);
  let goal = makeGoal(),
    peer;
  const writes = [],
    sendTurns = [],
    reads = [],
    failures = [];
  p.on("pageerror", (e) => failures.push(e.message));
  const notify = (method, params) =>
    peer.send(JSON.stringify({ method, params }));
  function replace(status, objective) {
    goal = makeGoal(status, objective);
    notify("thread/goal/updated", { threadId: main, goal });
  }
  try {
    await fixture([main, other], ({ peer: socket, method, params, id }) => {
      peer = socket;
      let result;
      if (method === "thread/goal/get") {
        reads.push(params.threadId);
        result =
          params.threadId === main
            ? { goal, canManage: true }
            : {
                goal: makeGoal("active", "Read only", other),
                canManage: false,
              };
      } else if (method === "web/preferences/get")
        result = {
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
        };
      else if (method === "web/goal/change") {
        writes.push(params);
        if (params.action === "pause") goal = { ...goal, status: "paused" };
        if (params.action === "resume") goal = { ...goal, status: "active" };
        if (params.action === "create")
          goal = makeGoal("active", params.objective);
        if (params.action === "delete") goal = null;
        result = { goal };
      } else if (["turn/start", "turn/steer"].includes(method)) {
        sendTurns.push(params);
        return false;
      } else return false;
      socket.send(JSON.stringify({ id, result }));
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${main}#token=fixture`);
    await p.locator("#session-goal").waitFor();
    const editor = p.locator("#message"),
      picker = p.locator("#composer-picker"),
      list = picker.getByRole("option"),
      send = p.locator("#send"),
      dialog = p.locator("#dialog");
    const activate = (n) => (phone ? n.tap() : n.click());
    const checkOptions = async (expected) => {
      await p.waitForFunction((e) => {
        const node = document.getElementById("composer-picker");
        return (
          !!e.length === !node.hidden &&
          (e.length === 0 ||
            JSON.stringify(
              [
                ...document.querySelectorAll(
                  "#composer-options [role=option] strong",
                ),
              ].map((x) => x.innerText),
            ) === JSON.stringify(e))
        );
      }, expected);
    };
    const sub = () => (phone ? activate(send) : editor.press("Enter"));
    const allOptions = (...transitions) => [
      ...transitions,
      "budget",
      "edit",
      "clear",
    ];
    const before = reads.length;
    const usageKey = "codex-web-command-usage";
    const previousUsage = await p.evaluate(
      (k) => sessionStorage.getItem(k),
      usageKey,
    );
    await editor.fill("/goal paused reminder");
    await editor.evaluate((n) => {
      n.setSelectionRange(7, 7);
      n.dispatchEvent(new Event("select"));
    });
    await checkOptions(["pause"]);
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal pause reminder");
    assert.equal(
      await p.evaluate((k) => sessionStorage.getItem(k), usageKey),
      previousUsage,
    );
    await editor.fill("/goal clear");
    await editor.evaluate((n) => {
      n.setSelectionRange(6, 11);
      n.dispatchEvent(new Event("select"));
    });
    await checkOptions([]);
    await editor.fill("/goal ");
    await checkOptions(allOptions("pause"));
    assert.equal(
      await picker.locator("#picker-title").innerText(),
      "Goal actions",
    );
    await editor.press("ArrowDown");
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal budget");
    assert(await editor.evaluate((n) => n === document.activeElement));
    assert(await picker.isHidden());
    assert.deepEqual(writes, []);
    assert(!(await dialog.isVisible()));
    await editor.fill("/goal p");
    await checkOptions(["pause"]);
    await editor.evaluate((n) => {
      n.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
      n.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
    });
    assert.equal(await editor.inputValue(), "/goal p");
    assert.deepEqual(writes, []);
    await activate(list.first());
    assert.equal(await editor.inputValue(), "/goal pause");
    assert(await picker.isHidden());
    assert.equal(reads.length, before);
    assert.deepEqual(writes, []);
    await editor.fill("/goal cl");
    await checkOptions(["clear"]);
    await sub();
    await p
      .locator("#notice")
      .filter({ hasText: /manage this session.s goal/ })
      .waitFor();
    assert.deepEqual(writes, []);
    assert(await dialog.isHidden());
    await editor.fill("/goal ");
    await checkOptions(allOptions("pause"));
    await sub();
    await frame(p);
    assert.deepEqual(writes, []);
    assert(await p.locator("#session-goal").evaluate((n) => n.open));
    if (phone) {
      await editor.fill("/goal p");
      await editor.press("Enter");
      assert.equal(await editor.inputValue(), "/goal p\n");
      assert.deepEqual(writes, []);
    }
    await editor.fill("/goal c");
    await checkOptions(["clear"]);
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal clear");
    await sub();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /delete/i);
    assert.deepEqual(writes, []);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await editor.fill("/goal p");
    await checkOptions(["pause"]);
    const obsolete = await list.first().elementHandle();
    replace("paused");
    await checkOptions([]);
    await obsolete.evaluate((e) => e.click());
    assert.equal(await editor.inputValue(), "/goal p");
    assert.deepEqual(writes, []);
    await editor.fill("/goal ");
    await checkOptions(allOptions("resume"));
    await editor.fill("/goal r");
    await checkOptions(["resume"]);
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal resume");
    assert.deepEqual(writes, []);
    await editor.press(phone ? "Control+Enter" : "Enter");
    await p.waitForFunction(
      () => document.getElementById("message").value === "",
    );
    assert.deepEqual(
      writes.map((x) => x.action),
      ["resume"],
    );
    replace("budgetLimited");
    await p
      .locator("#goal-status")
      .filter({ hasText: "Budget limited" })
      .waitFor();
    await editor.fill("/goal r");
    await checkOptions(["resume"]);
    await editor.press("Tab");
    await sub();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /budget/i);
    assert.equal(writes.length, 1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    replace("complete");
    await editor.fill("/goal ");
    await checkOptions(allOptions());
    await editor.fill("/goal ed");
    await checkOptions(["edit"]);
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal edit");
    await editor.fill("/goal b ");
    await checkOptions([]);
    await editor.fill("/goal BUDGET");
    await editor.evaluate((n) => {
      n.setSelectionRange(7, 7);
      n.dispatchEvent(new Event("select"));
    });
    await checkOptions(["budget"]);
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal budget");
    await editor.fill("/goal b");
    await checkOptions(["budget"]);
    await editor.evaluate((n) => {
      n.value = "/goal clear";
      n.setSelectionRange(11, 11);
    });
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), "/goal clear");
    assert.equal(writes.length, 1);
    goal = null;
    notify("thread/goal/cleared", { threadId: main });
    await p.locator("#session-goal").waitFor({ state: "hidden" });
    await editor.fill("/goal Plan an approach");
    await checkOptions([]);
    await sub();
    await p.waitForFunction(
      () => document.getElementById("message").value === "",
    );
    assert.equal(writes.at(-1).action, "create");
    assert.equal(writes.at(-1).objective, "Plan an approach");
    await editor.fill("/goal c");
    await checkOptions(["clear"]);
    const previous = await list.first().elementHandle();
    await p.locator("#switch-session").click();
    await p.locator("#navigator-search").fill("Fixture 1");
    await p
      .locator("#navigator-list [role=option]")
      .filter({ hasText: "Fixture 1" })
      .first()
      .click();
    await p.locator("#session-goal").filter({ hasText: "Read only" }).waitFor();
    await editor.fill("/goal ");
    await checkOptions([]);
    await previous.evaluate((e) => e.click());
    assert.equal(await editor.inputValue(), "/goal ");
    assert.equal(writes.length, 2);
    assert.deepEqual(sendTurns, []);
    assert.deepEqual(failures, []);
  } finally {
    await p.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await check(b, false);
    await check(b, true);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});

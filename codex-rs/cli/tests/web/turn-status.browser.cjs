const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const time = new Date("2026-04-12T12:00:00Z");
const startedAt = time.getTime() / 1000 - 130;
const active = (activeFlags = []) => ({ type: "active", activeFlags });
const idle = { type: "idle" };
async function run(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1320, height: 820 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const p = await ctx.newPage();
    let socket;
    const rows = [first, second].map((id, n) => ({
      id,
      name: `Status fixture ${n + 1}`,
      cwd: "/workspace/sample",
      status: n ? idle : active(),
      canAcceptDirectInput: true,
      historyMode: "paginated",
    }));
    const turn = {
      id: "first-turn",
      status: "inProgress",
      startedAt,
      items: [{ id: "message", type: "agentMessage", text: "Existing text" }],
    };
    const histories = new Map([
      [first, [turn]],
      [second, []],
    ]);
    await fixture([first, second], ({ peer, id, method, params }) => {
      socket = peer;
      const thread = rows.find((r) => r.id === params?.threadId);
      let result;
      if (method === "thread/list")
        result = {
          data: params.sectionId || params.sourceKinds?.length ? [] : rows,
          nextCursor: null,
        };
      else if (method === "thread/resume")
        result = {
          thread,
          initialTurnsPage: {
            data: histories.get(thread.id),
            nextCursor: null,
          },
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(p);
    const send = (method, params, id) =>
      socket.send(JSON.stringify({ method, params, id }));
    const status = (threadId, value) => {
      rows.find((r) => r.id === threadId).status = value;
      send("thread/status/changed", { threadId, status: value });
    };
    const expectLabel = (text) =>
      p.waitForFunction((label) => {
        const node = document.getElementById("turn-state-label");
        return node.textContent === label && node.checkVisibility();
      }, text);
    async function select(id) {
      if (mobile) await p.locator("#back").click();
      await p.locator(`.session-row[data-thread-id="${id}"]`).click();
    }
    await p.clock.setFixedTime(time);
    await p.goto(`${origin}/?thread=${first}#token=test`);
    const bar = p.locator("#turn-status"),
      elapsed = p.locator("#turn-elapsed");
    await expectLabel("Working");
    await elapsed.getByText("Turn elapsed 2m 10s", { exact: true }).waitFor();
    assert(await p.locator("#turn-state-label[role=status]").isVisible());
    assert(
      await elapsed.evaluate((n) => !n.closest('[role="status"],[aria-live]')),
    );
    assert(
      await bar.evaluate(
        (n) =>
          n.getBoundingClientRect().bottom <=
          document.getElementById("message").getBoundingClientRect().top,
      ),
    );
    await p.evaluate(() => {
      window.clockMutations = [];
      for (const id of ["messages", "turn-state-label"]) {
        new MutationObserver(() => window.clockMutations.push(id)).observe(
          document.getElementById(id),
          { subtree: true, childList: true, characterData: true },
        );
      }
    });
    await p.clock.setFixedTime(new Date(time.getTime() + 1000));
    await elapsed.getByText("Turn elapsed 2m 11s", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.clockMutations), []);
    status(second, active(["waitingOnUserInput"]));
    send(
      "item/commandExecution/requestApproval",
      { threadId: second, turnId: "unrelated", command: "echo sample" },
      70,
    );
    status(first, active(["waitingOnApproval"]));
    await expectLabel("Waiting for approval");
    status(first, active(["waitingOnUserInput"]));
    await expectLabel("Waiting for your input");
    status(first, active());
    await expectLabel("Working");
    const scope = { threadId: first, turnId: turn.id };
    send(
      "item/commandExecution/requestApproval",
      { ...scope, command: "echo sample" },
      71,
    );
    await expectLabel("Waiting for approval");
    send("serverRequest/resolved", { threadId: first, requestId: 71 });
    await expectLabel("Working");
    send("item/tool/requestUserInput", { ...scope, questions: [] }, 72);
    await expectLabel("Waiting for your input");
    send("serverRequest/resolved", { threadId: first, requestId: 72 });
    await expectLabel("Working");
    send("turn/completed", {
      threadId: first,
      turn: { ...turn, status: "completed" },
    });
    status(first, idle);
    await bar.waitFor({ state: "hidden" });
    status(second, idle);
    await select(second);
    await p
      .locator("#conversation-title")
      .getByText(rows[1].name, { exact: true })
      .waitFor();
    assert(!(await bar.isVisible()));
    const noTime = { id: "no-time", items: [], status: "inProgress" };
    histories.set(second, [noTime]);
    status(second, active());
    send("turn/started", { threadId: second, turn: noTime });
    await expectLabel("Working");
    assert.equal(await elapsed.textContent(), "");
    socket.close();
    await p.waitForFunction(
      () => document.getElementById("connection").dataset.state !== "connected",
    );
    assert(!(await bar.isVisible()));
    await expectLabel("Working");
    assert.equal(await elapsed.textContent(), "");
    send("turn/completed", {
      threadId: second,
      turn: { ...noTime, status: "completed" },
    });
    status(second, idle);
    await bar.waitFor({ state: "hidden" });
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await run(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

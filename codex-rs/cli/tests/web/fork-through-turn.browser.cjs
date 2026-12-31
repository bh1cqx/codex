const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const parent = uuid(1);
const child = uuid(2);
const other = uuid(3);
const topics = [
  "Load the measurements",
  "Review the chart",
  "Publish the report",
];
const label = "Fork through this turn";
const button = (page, turn) =>
  page
    .locator(`.turn-recap[data-turn-id="${turn.id}"]`)
    .getByRole("button", { name: label, exact: true });

function sessionFixture({
  version = "0.174.0",
  active = false,
  font = 14,
  writable = true,
  historyMode = "paginated",
} = {}) {
  const turns = topics.map((topic, i) => ({
    id: uuid(11 + i),
    status: active && i === 2 ? "inProgress" : "completed",
    itemsView: "full",
    ...(i === 0 ? {} : { durationMs: 96000 }),
    items: [
      {
        id: `ask-${i}`,
        type: "userMessage",
        content: [{ type: "text", text: topic }],
      },
      {
        id: `answer-${i}`,
        type: "agentMessage",
        phase: "final_answer",
        text: `Finished: ${topic}.`,
      },
    ],
  }));
  const sessions = new Map([
    [parent, ["Parent report", turns]],
    [other, ["Other report", []]],
  ]);
  const calls = [];
  let refusal = false;
  const thread = (id) => ({
    id,
    name: sessions.get(id)[0],
    cwd: "/work/report",
    source: "cli",
    status:
      active && id === parent
        ? { type: "active", activeFlags: [] }
        : { type: "idle" },
    ...(writable === null ? {} : { canAcceptDirectInput: writable }),
    ...(historyMode === null ? {} : { historyMode }),
    ephemeral: false,
  });
  const setup = fixture([parent, other], ({ peer, id, method, params }) => {
    const reply = (result) => peer.send(JSON.stringify({ id, result }));
    calls.push({ method, params });
    if (method === "initialize")
      reply({ userAgent: `codex/${version}`, codexHome: "/work/profile" });
    else if (method === "web/preferences/get")
      reply({
        palette: "github",
        colorScheme: "light",
        desktopFontSizes: { other: font },
        mobileFontSizes: { other: font },
      });
    else if (method === "thread/list")
      reply({
        data:
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : [...sessions.keys()].map(thread),
        nextCursor: null,
      });
    else if (method === "thread/resume" || method === "thread/read")
      reply({
        thread: thread(params.threadId),
        initialTurnsPage: {
          data: sessions.get(params.threadId)[1].toReversed(),
          nextCursor: null,
        },
      });
    else if (method === "thread/turns/list")
      reply({
        data: sessions.get(params.threadId)[1].toReversed(),
        nextCursor: null,
      });
    else if (method === "thread/items/list")
      reply({
        data:
          sessions
            .get(params.threadId)[1]
            .find((turn) => turn.id === params.turnId)
            ?.items.toReversed()
            .map((item) => ({ item })) ?? [],
        nextCursor: null,
      });
    else if (method === "thread/fork") {
      if (refusal) {
        refusal = false;
        peer.send(
          JSON.stringify({
            id,
            error: {
              code: -32602,
              message: "The selected turn is no longer available.",
            },
          }),
        );
      } else {
        const index = params.lastTurnId
          ? turns.findIndex((turn) => turn.id === params.lastTurnId)
          : turns.length - 1;
        assert(index >= 0);
        sessions.set(child, ["Forked report", turns.slice(0, index + 1)]);
        reply({ thread: thread(child) });
      }
    } else return false;
    return true;
  });
  return {
    calls,
    setup,
    turns,
    rejectNext() {
      refusal = true;
    },
  };
}

async function verify(
  browser,
  {
    index = 1,
    phone = false,
    active = false,
    reject = false,
    version,
    fixed = false,
    available = true,
    writable = true,
    historyMode,
    fullFork = true,
  } = {},
) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 780 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const host = sessionFixture({
    active,
    version,
    writable,
    historyMode,
    font: phone ? 24 : 14,
  });
  const activate = (node) => (phone ? node.tap() : node.press("Enter"));
  try {
    await host.setup(page);
    if (fixed) {
      await page.goto(`${origin}/?thread=${parent}&view=session#token=test`);
    } else {
      await page.goto(origin + "/#token=test");
      await activate(page.locator(`.session-row[data-thread-id="${parent}"]`));
    }
    await page.locator('[data-item-id="answer-1"]').first().waitFor();
    const action = button(page, host.turns[index]);
    if (!available) {
      assert.equal(
        await page.getByRole("button", { name: label, exact: true }).count(),
        0,
      );
      if (fixed || writable !== true || !fullFork) {
        assert(!host.calls.some((call) => call.method === "thread/fork"));
        return;
      }
      await activate(page.locator("#thread-actions"));
      await activate(page.locator('#thread-actions-menu [data-action="fork"]'));
      await page.waitForURL((u) => u.searchParams.get("thread") === child);
      assert.deepEqual(
        host.calls
          .filter((call) => call.method === "thread/fork")
          .map((call) => call.params),
        [{ threadId: parent, excludeTurns: true }],
      );
      return;
    }
    await assert.doesNotReject(
      action.waitFor(),
      "Completed turns should offer Fork through this turn",
    );
    if (active) assert(await button(page, host.turns[2]).isHidden());
    const draft = page.locator("#message");
    await draft.fill("Keep my unsent parent draft.");
    const expectedTurns = [index];
    if (reject) host.rejectNext();
    await activate(action);
    if (reject) {
      await page
        .getByText("The selected turn is no longer available.", { exact: true })
        .first()
        .waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
      assert.equal(await draft.inputValue(), "Keep my unsent parent draft.");
      expectedTurns.push(0);
      await activate(button(page, host.turns[0]));
    }
    const last = expectedTurns.at(-1);
    await page.waitForURL((u) => u.searchParams.get("thread") === child);
    await page
      .locator("#conversation-title")
      .getByText("Forked report", { exact: true })
      .waitFor();
    const answers = page.locator('[data-item-id^="answer-"]');
    await answers.nth(last).waitFor();
    assert.deepEqual(
      await answers.evaluateAll((nodes) => nodes.map((n) => n.dataset.itemId)),
      topics.slice(0, last + 1).map((_, i) => `answer-${i}`),
    );
    assert.equal(await draft.inputValue(), "");
    assert.equal(
      await page.evaluate(
        (id) => sessionStorage.getItem(`codex-draft:${id}`),
        parent,
      ),
      "Keep my unsent parent draft.",
    );
    assert.deepEqual(
      host.calls
        .filter((call) => call.method === "thread/fork")
        .map((call) => call.params),
      expectedTurns.map((i) => ({
        threadId: parent,
        lastTurnId: host.turns[i].id,
        excludeTurns: true,
      })),
    );
    assert(
      !host.calls.some((call) =>
        ["thread/rollback", "turn/start", "turn/steer"].includes(call.method),
      ),
    );
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await verify(browser, {
        index: 0,
        version: "0.145.0",
        historyMode: "legacy",
      });
      await verify(browser, {
        version: "0.145.0",
        historyMode: "paginated",
        available: false,
        fullFork: false,
      });
      await verify(browser, { index: 1, phone: true, active: true });
      await verify(browser, {
        index: 2,
        version: "0.146.0",
        historyMode: "paginated",
      });
      await verify(browser, { reject: true, phone: true });
      for (const version of ["0.142.5", "unknown"])
        await verify(browser, { available: false, version });
      for (const writable of [false, null])
        await verify(browser, { available: false, writable });
      await verify(browser, { version: "0.145.0", historyMode: null });
      for (const historyMode of ["unrecognized", ""])
        await verify(browser, {
          available: false,
          fullFork: false,
          historyMode,
        });
      await verify(browser, { available: false, fixed: true });
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

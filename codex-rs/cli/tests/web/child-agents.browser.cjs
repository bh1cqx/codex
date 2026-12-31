// Isolated browser fixture using the same thread items and notifications as the daemon.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [root, parent, alpha, beta, gamma, sibling, saved, foreign] = Array.from(
  { length: 8 },
  (_, n) => `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
);
const parentPath = "/root/team";
function activity(id, kind, agentThreadId, agentPath, completedAtMs) {
  return {
    id,
    type: "subAgentActivity",
    kind,
    agentThreadId,
    agentPath,
    completedAtMs,
  };
}
function tool(id, tool, receiverThreadIds, agentsStates = {}, completedAtMs) {
  return {
    id,
    type: "collabAgentToolCall",
    tool,
    status: "completed",
    senderThreadId: parent,
    receiverThreadIds,
    agentsStates,
    completedAtMs,
  };
}
const parentRow = {
  id: parent,
  parentThreadId: root,
  name: "Parent fixture",
  cwd: "/fixture",
  status: { type: "idle" },
  canAcceptDirectInput: true,
  source: {
    subAgent: {
      thread_spawn: { parent_thread_id: root, agent_path: parentPath },
    },
  },
};
const savedRow = {
  id: saved,
  parentThreadId: parent,
  name: "Saved child",
  cwd: "/fixture",
  status: { type: "notLoaded" },
};
const foreignRow = {
  id: foreign,
  parentThreadId: sibling,
  name: "Another parent’s child",
  cwd: "/fixture",
  status: { type: "idle" },
};
const history = [
  activity("alpha-start", "started", alpha, `${parentPath}/alpha`, 10),
  tool(
    "failed-spawn",
    "spawnAgent",
    [sibling],
    { [sibling]: { status: "notFound" } },
    15,
  ),
  tool("spawn-beta", "spawnAgent", [beta], {}, 20),
  tool("wait-unknown", "wait", [beta, sibling, foreign, root, parent], {}, 22),
  tool(
    "async-update",
    "wait",
    [alpha],
    { [alpha]: { status: "running" } },
    120,
  ),
  activity("later-display-row", "completed", alpha, `${parentPath}/alpha`, 80),
  activity(
    "gamma-interrupted",
    "interrupted",
    gamma,
    `${parentPath}/gamma`,
    50,
  ),
  activity("beta-rename", "interacted", beta, `${parentPath}/beta`, 33),
  activity("sibling-message", "interacted", sibling, "/root/sibling", 28),
  ...Array.from({ length: 40 }, (_, n) => ({
    id: `m${n}`,
    type: "agentMessage",
    text: `Long fixture response ${n}`,
  })),
];
function setup() {
  const calls = [],
    peers = new Set();
  return {
    calls,
    peers,
    emit(item) {
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "item/completed",
            params: { threadId: parent, turnId: "turn-one", item },
          }),
        );
    },
    handle({ id, method, params, peer }) {
      peers.add(peer);
      calls.push([method, params]);
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/preferences/get") {
        send({ colorScheme: "system", palette: "github", fontFamilies: { title: "georgia", session: "verdana" } });
        return true;
      }
      if (method === "thread/list") {
        send({
          data:
            !params.archived && !params.sectionId
              ? [parentRow, savedRow, foreignRow]
              : [],
          nextCursor: null,
        });
        return true;
      }
      if (method === "thread/resume" || method === "thread/read") {
        const isParent = params.threadId === parent;
        const thread = isParent
          ? parentRow
          : {
              id: params.threadId,
              parentThreadId: parent,
              source: {
                subAgent: { thread_spawn: { parent_thread_id: parent } },
              },
              name: "Child snapshot",
              cwd: "/fixture",
              status: { type: "idle" },
              canAcceptDirectInput: false,
            };
        let items = isParent
          ? history
          : [
              {
                id: "child-result",
                type: "agentMessage",
                text: "Fixture child result.",
              },
            ];
        send({
          thread,
          initialTurnsPage: {
            data: [{ id: "turn-one", status: "completed", items }],
            nextCursor: null,
          },
        });
        return true;
      }
      return false;
    },
  };
}
async function verify(browser, fixed) {
  const ctx = await browser.newContext({
    viewport: { width: fixed ? 320 : 1280, height: 700 },
    isMobile: fixed,
    hasTouch: fixed,
  });
  try {
    const rpc = setup(),
      page = await ctx.newPage();
    await fixture([parent, alpha], rpc.handle)(ctx);
    await page.goto(
      origin + `/?thread=${parent}${fixed ? "&view=session" : ""}#token=test`,
    );
    const panel = page.locator("#child-agents"),
      summary = page.locator("#child-agents-summary");
    const progress = page.locator("#child-progress"),
      rows = page.locator("#child-agent-list > li");
    const status = (id) =>
      rows
        .locator(`xpath=self::*[@data-child-id="${id}"]`)
        .locator(".child-status");
    const expected = fixed ? 3 : 4; // Fixed windows read only the selected thread and its recorded items.
    await progress
      .getByText(`0 of ${expected} agents completed`, { exact: true })
      .waitFor();
    assert.equal(await panel.evaluate((e) => e.open), false);
    assert.ok(
      (await page.locator("#child-outcomes").textContent()).includes(
        "1 interrupted",
      ),
    );
    await page
      .locator("#history")
      .evaluate((n) => (n.scrollTop = n.scrollHeight));
    assert.ok(
      await summary.evaluate((n) => {
        const r = n.getBoundingClientRect();
        return (
          r.top >= 0 &&
          r.bottom <= innerHeight &&
          document.elementFromPoint(r.left + 4, r.top + 4) === n
        );
      }),
    );
    await summary.click();
    assert.equal(await rows.count(), expected);
    assert.match(await rows.first().locator("a").evaluate(el => getComputedStyle(el).fontFamily), /Georgia/);
    assert.match(await status(alpha).evaluate(el => getComputedStyle(el).fontFamily), /Verdana/);
    assert.equal(await status(alpha).getAttribute("data-status"), "working");
    const surface = chip => chip.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(await surface(status(alpha)), "rgba(0, 0, 0, 0)");
    assert.equal(await status(alpha).textContent(), "Running");
    assert.equal(await status(beta).textContent(), "Unknown");
    assert.equal(await status(gamma).textContent(), "Interrupted");
    if (!fixed) {
      assert.equal(await status(saved).textContent(), "Saved");
      assert.equal(await surface(status(saved)), "rgba(0, 0, 0, 0)");
      for (const peer of rpc.peers) peer.send(JSON.stringify({
        method: "thread/status/changed", params: { threadId: saved, status: { type: "idle" } },
      }));
      await status(saved).filter({ hasText: /^Idle$/ }).waitFor();
      assert.equal(await status(saved).evaluate(el => getComputedStyle(el).outlineStyle), "solid");
    }
    const untouched = rows.locator(`xpath=self::*[@data-child-id="${beta}"]`);
    await untouched.evaluate(row => {
      const first = Object.getOwnPropertyDescriptor(Element.prototype, "firstElementChild").get;
      row.visits = 0;
      Object.defineProperty(row, "firstElementChild", { configurable: true, get() {
        row.visits++;
        return first.call(this);
      } });
    });
    // A live update to an earlier-positioned item takes priority over an older completed row.
    rpc.emit(
      tool("async-update", "wait", [alpha], { [alpha]: { status: "errored" } }),
    );
    await status(alpha).getByText("Failed", { exact: true }).waitFor();
    assert.equal(await untouched.evaluate(row => {
      delete row.firstElementChild;
      return row.visits;
    }), 0, "An unchanged sibling keeps its rendered fields");
    assert.ok(
      (await page.locator("#child-outcomes").textContent()).includes(
        "1 failed",
      ),
    );
    rpc.emit(
      tool("beta-finish", "wait", [beta], { [beta]: { status: "completed" } }),
    );
    await progress
      .getByText(`1 of ${expected} agents completed`, { exact: true })
      .waitFor();
    rpc.emit(activity("late-spawn", "started", beta, `${parentPath}/beta`));
    rpc.emit(activity("mail", "interacted", beta, `${parentPath}/beta`));
    await page.waitForFunction(() =>
      document.querySelector('[data-item-id="late-spawn"]'),
    );
    assert.equal(await status(beta).textContent(), "Completed");
    rpc.emit(
      tool("resume", "resumeAgent", [beta], { [beta]: { status: "running" } }),
    );
    await status(beta).getByText("Running", { exact: true }).waitFor();
    rpc.emit(
      tool("gamma-stop", "closeAgent", [gamma], {
        [gamma]: { status: "shutdown" },
      }),
    );
    await status(gamma).getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await rows.count(), expected);
    assert.equal(await panel.evaluate((e) => e.open), true);
    assert.equal(
      rpc.calls.filter(
        ([method, params]) =>
          method === "thread/resume" && params.threadId !== parent,
      ).length,
      0,
    );
    const link = panel.getByRole("link", {
      name: `${parentPath}/alpha`,
      exact: true,
    });
    const destination = new URL(await link.getAttribute("href"));
    assert.equal(destination.searchParams.get("thread"), alpha);
    assert.equal(destination.hash, "");
    assert.equal(destination.searchParams.get("view"), fixed ? "session" : null);
    const [child] = await Promise.all([
      ctx.waitForEvent("page"),
      fixed ? link.tap() : link.click({ modifiers: ["Control"] }),
    ]);
    await child.getByText("Fixture child result.", { exact: true }).waitFor();
    assert.equal(new URL(child.url()).searchParams.get("thread"), alpha);
    assert.equal(await child.evaluate(() => window.opener), null);
    assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
    assert.ok(await child.locator("#message").isDisabled());
    await child.close();
    if (!fixed) {
      await link.click();
      await page.getByText("Fixture child result.", { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), alpha);
      assert.equal(await page.locator("#message").isDisabled(), true);
      await page.locator("#parent-session").click();
      await summary.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
      assert.equal(await panel.evaluate((e) => e.open), false);
      await summary.click();
      await panel
        .getByRole("link", { name: `${parentPath}/beta`, exact: true })
        .click();
      await page.getByText("Fixture child result.", { exact: true }).waitFor();
      await page.goBack();
      await summary.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
    }
  } finally {
    await ctx.close();
  }
}
async function verifyChildTurns(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    const now = 1700000000;
    const children = [alpha, beta, gamma];
    const threads = children.map((id) => ({
      id,
      parentThreadId: parent,
      status: { type: "idle" },
      updatedAt: now,
    }));
    const heads = new Map(
      children.map((id, i) => [
        id,
        {
          id: `first-${i}`,
          status: ["completed", "interrupted", "failed"][i],
          startedAt: now,
          completedAt: now + 1,
          items: [],
        },
      ]),
    );
    const spawns = children.map((id) =>
      tool(
        `spawn-${id}`,
        "spawnAgent",
        [id],
        {
          [id]: { status: "pendingInit" },
        },
        now * 1000 + 885,
      ),
    );
    let socket;
    await fixture([parent], ({ peer, id, method, params }) => {
      socket = peer;
      let result;
      if (method === "thread/list")
        result = {
          data:
            params.sectionId || params.sourceKinds.length
              ? []
              : [parentRow, ...threads],
          nextCursor: null,
        };
      else if (method === "thread/resume")
        result = {
          thread: parentRow,
          initialTurnsPage: {
            data: [{ id: "parent-work", status: "completed", items: spawns }],
            nextCursor: null,
          },
        };
      else if (method === "thread/turns/list")
        result = {
          data: heads.has(params.threadId) ? [heads.get(params.threadId)] : [],
          nextCursor: null,
        };
      else if (method === "thread/items/list" && params.threadId === gamma) {
        peer.send(
          JSON.stringify({
            id,
            error: { code: -32602, message: "Item index unavailable" },
          }),
        );
        return true;
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${parent}#token=test`);
    const panel = page.locator("#child-agents");
    await panel.locator("summary").click();
    const expect = (id, label) =>
      panel
        .locator(`[data-child-id="${id}"] .child-status`)
        .getByText(label, { exact: true })
        .waitFor();
    await expect(alpha, "Completed");
    await expect(beta, "Interrupted");
    await expect(gamma, "Failed");
    assert.equal(
      await panel.locator("#child-progress").innerText(),
      "1 of 3 agents completed",
    );
    const send = (method, params) =>
      socket.send(JSON.stringify({ method, params }));
    const followup = tool(
      "resume",
      "resumeAgent",
      [alpha],
      { [alpha]: { status: "running" } },
      (now + 3) * 1000 + 60,
    );
    send("item/completed", {
      threadId: parent,
      turnId: "parent-work",
      item: followup,
    });
    await expect(alpha, "Running");
    await page.locator("#refresh").click();
    await expect(alpha, "Running");
    heads.set(alpha, {
      id: "next",
      status: "completed",
      startedAt: now + 3,
      completedAt: now + 4,
      items: [],
    });
    threads[0].updatedAt = now + 4;
    await page.locator("#refresh").click();
    await expect(alpha, "Completed");
    const post = tool(
      "follow",
      "followupTask",
      [alpha],
      {},
      (now + 4) * 1000 + 700,
    );
    send("item/completed", {
      threadId: parent,
      turnId: "parent-work",
      item: post,
    });
    await expect(alpha, "Follow-up sent");
    assert.equal(
      await panel.locator("#child-progress").innerText(),
      "0 of 3 agents completed",
    );
    // The catalog reports activity while the previous completed turn is still the newest saved header.
    threads[0].status = { type: "active", activeFlags: ["waitingOnApproval"] };
    send("thread/status/changed", {
      threadId: alpha,
      status: threads[0].status,
    });
    await expect(alpha, "Waiting for approval");
    await page.locator("#refresh").click();
    await page.waitForFunction(
      () => !document.getElementById("refresh").disabled,
    );
    await expect(alpha, "Waiting for approval");
    threads[0].status = { type: "systemError" };
    send("thread/status/changed", {
      threadId: alpha,
      status: threads[0].status,
    });
    await expect(alpha, "Failed");
    send("item/completed", {
      threadId: parent,
      turnId: "parent-work",
      item: tool("end", "wait", [alpha], {
        [alpha]: { status: "interrupted" },
      }),
    });
    await expect(alpha, "Interrupted");
  } finally {
    await page.close();
  }
}
async function verifySavedChildren(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 360 : 1100, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const queries = [];
  let fails = true,
    held,
    pageReply,
    socket,
    latestChildStatus = "completed",
    empty = false,
    hold = false;
  const child = (id, label, owner = parent) => ({
    id,
    name: label,
    status: { type: "notLoaded" },
    source: {
      subAgent: {
        thread_spawn: { parent_thread_id: owner, agent_path: `/root/${label}` },
      },
    },
    parentThreadId: owner,
  });
  const hit = (el) => (phone ? el.tap() : el.click());
  try {
    await fixture([parent, root], ({ peer, id, method, params }) => {
      socket = peer;
      if (["thread/read", "thread/resume"].includes(method) && params.threadId === beta) {
        peer.send(JSON.stringify({ id, result: {
          thread: { ...child(beta, "editor"), canAcceptDirectInput: true, historyMode: "paginated", cwd: "/project" },
          initialTurnsPage: { data: [], nextCursor: null },
        } }));
        return true;
      }
      const reply = (data, nextCursor = null) =>
        peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (method === "initialize")
        peer.send(
          JSON.stringify({ id, result: { userAgent: "codex/0.174.0" } }),
        );
      else if (method === "thread/turns/list" && params.threadId === alpha) {
        assert.equal(params.itemsView, "notLoaded");
        assert.equal(params.limit, 1);
        reply([{ id: "saved-child-work", status: latestChildStatus, items: [] }]);
      } else if (method === "thread/list" && params.parentThreadId) {
        queries.push(params);
        assert.equal(params.parentThreadId, parent);
        assert.equal(params.currentAccountOnly, true);
        assert.deepEqual(params.sourceKinds, ["subAgent"]);
        if (hold) held = () => reply([child(gamma, "retired")]);
        else if (empty) reply([]);
        else if (!params.cursor)
          reply(
            [
              child(alpha, "reviewer"),
              child(gamma, "grandchild", alpha),
              { ...child(sibling, "conflict"), parentThreadId: alpha },
              { ...child(foreign, "fork"), forkedFromId: parent },
              { ...child(saved, "side"), attachedToThreadId: parent },
              { ...child(root, "temp"), ephemeral: true },
            ],
            "next-page",
          );
        else if (fails) {
          fails = false;
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Temporary lookup failure" },
            }),
          );
        } else
          pageReply = () =>
            reply([child(alpha, "reviewer"), child(beta, "editor")]);
      } else if (
        method === "thread/list" &&
        params.sourceKinds?.includes("subAgent") &&
        !params.sectionId
      ) {
        reply([
          { ...child(foreign, "wrong-family", root), parentThreadId: parent },
        ]);
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    const row = (id) => page.locator(`[data-thread-id="${id}"].session-row`);
    const panel = page.locator("#child-agents"),
      links = panel.getByRole("link"),
      pager = panel.locator("#child-agents-more");
    const find = page.getByRole("menuitem", {
      name: "Find child agents",
      exact: true,
    });
    const header = async () => {
      await hit(page.locator("#thread-actions"));
      await hit(find);
    };
    await row(parent).waitFor();
    assert.equal(queries.length, 0);
    await hit(
      page
        .locator(`[id="session-entry-${parent}"]`)
        .getByRole("button", { name: /Actions for/ }),
    );
    await hit(find);
    await links.filter({ hasText: "/root/reviewer" }).waitFor();
    assert.equal(await links.count(), 1);
    await panel.locator(".child-status").getByText("Completed", { exact: true }).waitFor();
    assert.equal(await row(alpha).count(), 0);
    latestChildStatus = "failed";
    socket.send(JSON.stringify({ method: "turn/completed", params: {
      threadId: alpha, turn: { id: "saved-child-work", status: latestChildStatus },
    } }));
    await panel.locator(".child-status").getByText("Failed", { exact: true }).waitFor();
    assert.equal(await panel.evaluate((e) => e.open), true);
    assert.equal(queries.length, 1);
    await page.locator("#message").fill("Keep my parent draft");
    await hit(pager);
    await panel.getByText("Temporary lookup failure").waitFor();
    await hit(pager);
    await panel.getByText("Finding child agents…").waitFor();
    const status = (id, value) =>
      socket.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { threadId: id, status: value },
        }),
      );
    for (const id of [alpha, beta])
      status(id, { type: "active", activeFlags: ["waitingOnApproval"] });
    const badge = (id) =>
      panel.locator(`[data-child-id="${id}"] .child-status`);
    await badge(alpha).filter({ hasText: "Waiting for approval" }).waitFor();
    pageReply();
    await badge(beta).filter({ hasText: "Waiting for approval" }).waitFor();
    assert.equal(await badge(alpha).textContent(), "Waiting for approval");
    status(beta, { type: "systemError" });
    await badge(beta).filter({ hasText: "Failed" }).waitFor();
    await links.filter({ hasText: "/root/editor" }).waitFor();
    assert.equal(await links.count(), 2);
    assert.equal(await pager.isVisible(), false);
    assert.deepEqual(
      queries.map((q) => q.cursor),
      [undefined, "next-page", "next-page"],
    );
    await hit(links.filter({ hasText: "/root/editor" }));
    await page.waitForURL((u) => u.searchParams.get("thread") === beta);
    const heading = page.locator("#conversation-title");
    await heading.getByText("editor", { exact: true }).waitFor();
    await page.goBack();
    await page.waitForURL((u) => u.searchParams.get("thread") === parent);
    await heading.getByText("Fixture 0", { exact: true }).waitFor();
    await page.waitForFunction(
      () => document.getElementById("message").value === "Keep my parent draft",
    );
    empty = true;
    await header();
    await panel.getByText("No saved child agents found.").waitFor();
    hold = true;
    await header();
    await panel.getByText("Finding child agents…").waitFor();
    assert(held);
    await page.goBack();
    await row(root).waitFor();
    await hit(row(root));
    await page.waitForURL((u) => u.searchParams.get("thread") === root);
    held();
    await page.waitForFunction(
      () => !document.getElementById("child-agents").open,
    );
    assert.equal(await page.getByText("/root/retired").count(), 0);
  } finally {
    await page.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const browser = await engine.launch({
      executablePath:
        engine === chromium ? process.env.CHROMIUM_EXECUTABLE_PATH : undefined,
    });
    try {
      for (const phone of [false, true])
        await verifySavedChildren(browser, phone);
      await verifyChildTurns(browser);
      await verify(browser, false);
      await verify(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

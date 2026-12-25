const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 820 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(8000);
  const sessions = Array.from({ length: 128 }, (_, i) => ({
    id: `11000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Sample ${i + 1}`,
    cwd: "/collection",
    source: "cli",
    updatedAt: 1700000000 - i,
    status: { type: "notLoaded" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const older = sessions[121],
    live = sessions[122],
    child = sessions[123];
  for (const session of sessions.slice(0, 10)) session.cwd = "/short";
  live.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  child.source = {
    subAgent: { thread_spawn: { parent_thread_id: sessions[0].id } },
  };
  child.canAcceptDirectInput = false;
  const question = {
    id: "choice",
    type: "agentMessage",
    delivery: "async",
    phase: "final_answer",
    text: "Review both?",
    questions: [{ title: "Review both?", options: ["Both", "One"] }],
  };
  const reply = {
    id: "external-answer",
    type: "userMessage",
    content: [
      {
        type: "text",
        text: `<send_user_message_question_reply>\n${JSON.stringify([{ answer: "Both", question: question.text, questionItemId: JSON.stringify(["request_user_input_async", question.id, 0]) }])}\n</send_user_message_question_reply>`,
      },
    ],
  };
  let socket,
    answered = false,
    resumes = 0,
    failHistory = true,
    holdPage = false,
    delayed;
  const cursors = [],
    histories = new Map();
  try {
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "fixture/0.174.0" });
      else if (method === "thread/list") {
        if (params.sourceKinds?.includes("subAgentThreadSpawn")) {
          assert(params.currentAccountOnly && params.useStateDbOnly && !params.archived);
          send({ data: [child], nextCursor: null });
          return true;
        }
        const scan =
          params.archived === false &&
          !params.includedThreadIds &&
          !params.sectionId;
        if (scan) {
          assert(params.currentAccountOnly && params.useStateDbOnly);
          assert.equal(params.limit, 25);
          cursors.push([params.sourceKinds.length, params.cursor]);
        }
        const result = sessions.filter(
          (s) =>
            !params.sectionId &&
            !params.archived &&
            (!params.cwd || s.cwd === params.cwd) &&
            (!params.includedThreadIds ||
              params.includedThreadIds.includes(s.id)) &&
            (params.sourceKinds.length
              ? params.sourceKinds.includes(
                  typeof s.source === "object" ? "subAgent" : s.source,
                )
              : s.source === "cli"),
        );
        const start = Number(params.cursor) || 0,
          end = start + params.limit;
        const respond = () =>
          send({
            data: result.slice(start, end),
            nextCursor: end < result.length ? String(end) : null,
          });
        if (scan && holdPage) delayed = respond;
        else respond();
      } else if (method === "thread/loaded/list")
        send({ data: [live.id], nextCursor: null });
      else if (method === "web/catalog/loadedMembership")
        send({ excludedThreadIds: [] });
      else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") resumes++;
        send({
          thread: sessions.find((s) => s.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else if (method === "thread/turns/list") {
        histories.set(
          params.threadId,
          (histories.get(params.threadId) || 0) + 1,
        );
        if (failHistory && params.threadId === sessions[70].id) {
          failHistory = false;
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Read failed" },
            }),
          );
        } else
          send({
            data: [{ id: "turn", status: "completed", items: [] }],
            nextCursor: null,
          });
      } else if (method === "thread/items/list") {
        const items =
          params.threadId === older.id
            ? answered
              ? [reply, question]
              : [question]
            : params.threadId === child.id
              ? [question]
              : [];
        send({ data: items.map((item) => ({ item })), nextCursor: null });
      } else return false;
      return true;
    })(page);
    const actions = (node) => (phone ? node.tap() : node.press("Enter"));
    const needs = page.locator('[data-filter="attention"]'),
      count = needs.locator(".count");
    const catalog = page.locator("#catalog-decision-check"),
      inbox = page.locator("#decision-inbox"),
      inside = page.locator("#inbox-decision-check");
    const button = (p, name) => p.getByRole("button", { name, exact: true });
    await page.goto(origin + "/#token=test");
    await count.getByText("1", { exact: true }).waitFor();
    await actions(needs);
    await button(catalog, "Check older sessions").waitFor();
    await actions(page.locator("#open-decision-inbox"));
    await button(inside, "Check older sessions").waitFor();
    assert.deepEqual(cursors, []);
    let control = inside;
    if (!phone) {
      await actions(page.locator("#inbox-close"));
      control = catalog;
    }
    holdPage = true;
    await actions(button(control, "Check older sessions"));
    await button(control, "Stop checking").waitFor();
    await actions(button(control, "Stop checking"));
    await button(control, "Continue checking").waitFor();
    assert(delayed);
    holdPage = false;
    delayed();
    assert.equal(cursors.length, 1);
    await actions(button(control, "Continue checking"));
    await button(control, "Retry check").waitFor();
    assert.equal(histories.get(sessions[31].id), 1);
    await actions(button(control, "Retry check"));
    await button(control, "Check again").waitFor();
    await count.getByText("2", { exact: true }).waitFor();
    assert.equal(histories.get(sessions[31].id), 1);
    const scan = cursors.map(([cohort, c]) => `${cohort}/${c ?? "first"}`);
    assert.deepEqual(scan, [
      "0/first",
      "0/first",
      "0/25",
      "0/50",
      "0/50",
      "0/75",
      "0/100",
      "0/125",
      "3/first",
    ]);
    assert.match(
      await control.getByRole("status").textContent(),
      /127 saved sessions checked/,
    );
    if (!phone) await actions(page.locator("#open-decision-inbox"));
    const hit = inbox.locator(`[data-inbox-thread="${older.id}"]`);
    await hit.waitFor();
    assert.equal(resumes, 0);
    answered = true;
    socket.send(
      JSON.stringify({
        method: "item/completed",
        params: { threadId: older.id, turnId: "turn", item: reply },
      }),
    );
    await hit.waitFor({ state: "hidden" });
    await count.getByText("1", { exact: true }).waitFor();
    if (phone) await actions(page.locator("#inbox-close"));
    else {
      const keptFocus = await page.evaluate(async () => {
        document.querySelector("#inbox-close").click();
        const next = document.querySelector("#refresh");
        next.focus();
        await new Promise(requestAnimationFrame);
        return next === document.activeElement;
      });
      assert(
        keptFocus,
        "Closing the inbox reclaimed focus from the next control",
      );
    }
    await actions(page.locator("#refresh"));
    await count.getByText("1", { exact: true }).waitFor();
    assert.equal(resumes, 0);
    if (!phone) {
      await actions(page.locator("#filter-directory"));
      await actions(button(page, "/short"));
      await count.getByText("0", { exact: true }).waitFor();
      await catalog.waitFor({ state: "hidden" });
      await actions(page.locator("#open-decision-inbox"));
      await inside.waitFor({ state: "hidden" });
      await actions(page.locator("#inbox-close"));
      await actions(
        page.locator('#session-activity [data-scope=\"attention\"]'),
      );
      const openInbox = page.locator("#open-inbox-from-switcher");
      await openInbox.waitFor({ state: "visible" });
      await actions(openInbox);
      await button(inside, "Check older sessions").waitFor();
      await actions(button(inside, "Check older sessions"));
      await button(inside, "Check again").waitFor();
      assert.match(
        await inside.getByRole("status").textContent(),
        /127 saved sessions checked/,
      );
      await actions(page.locator("#inbox-close"));
      await catalog.waitFor({ state: "hidden" });
    }
  } finally {
    await page.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(b, phone);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

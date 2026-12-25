const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = Array.from(
  { length: 5 },
  (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
);
const [question, approval, working, idle, failed] = ids;
const names = [
  "Choose a report format",
  "Approve the report check",
  "Compare weekly totals",
  "Review sample tests",
  "Inspect failed import",
];
function sample(theme = "aurora", scheme = "dark", asyncQuestion = false, directories = [], questionStartedAtMs) {
  const records = ids.map((id, i) => ({
      id,
      name: names[i],
      cwd: directories[i] ?? "/workspace/reports",
      source: "cli",
      status:
        i <= 2
          ? { type: "active", activeFlags: [] }
          : i === 3
            ? { type: "idle" }
            : { type: "systemError" },
      historyMode: "paginated",
      model: "gpt-5.4",
      updatedAt: 1780056000 - i * 70,
      canAcceptDirectInput: true,
    })),
    peers = new Map(),
    pending = new Map(),
    historyCalls = [],
    searches = [],
    responses = [];
  const pendingPrompt = {
    id: "which-regions",
    type: "agentMessage",
    startedAtMs: questionStartedAtMs,
    delivery: "async",
    phase: "final_answer",
    text: "Which regions should the report include?",
    questions: [
      {
        title: "Which regions should the report include?",
        options: ["North only", "Both regions"],
      },
      { title: "Which period should it cover?", options: ["Week", "Month"] },
    ],
  };
  const history = new Map(
    records.map((r) => [
      r.id,
      [
        {
          id: `turn-${r.id}`,
          status: r.status.type === "active" ? "inProgress" : "completed",
          items:
            r.id === idle && asyncQuestion
              ? [
                  pendingPrompt,
                  {
                    id: "progress",
                    type: "agentMessage",
                    text: "Checking the remaining reports.",
                  },
                ]
              : [],
        },
      ],
    ]),
  );
  const notify = (method, params, request, owner) => {
    for (const [peer, selected] of peers)
      if (!owner || owner === selected)
        peer.send(JSON.stringify({ method, params, id: request }));
  };
  const status = (id, flag) => {
    const row = records.find((r) => r.id === id);
    row.status = { type: "active", activeFlags: flag ? [flag] : [] };
    notify("thread/status/changed", { threadId: id, status: row.status });
  };
  const request = (threadId, requestId, method, params) => {
    pending.set(requestId, threadId);
    notify(
      method,
      {
        threadId,
        turnId: `turn-${threadId}`,
        itemId: `input-${requestId}`,
        ...params,
      },
      requestId,
      threadId,
    );
  };
  let previewsReady;
  const initialPreviews = new Promise((resolve) => { previewsReady = resolve; });
  const previewed = new Set();
  const setup = fixture(ids, ({ peer, id, method, params, response }) => {
    if (!peers.has(peer)) {
      peers.set(peer, null);
      peer.onClose(() => peers.delete(peer));
    }
    const send = (result) => peer.send(JSON.stringify({ id, result }));
    if (
      [
        "thread/read",
        "thread/resume",
        "thread/turns/list",
        "thread/items/list",
      ].includes(method)
    )
      historyCalls.push(method);
    if (method === "thread/search") searches.push(params.searchTerm);
    if (!method) {
      const threadId = pending.get(id);
      if (!threadId) return false;
      responses.push({ threadId, response });
      pending.delete(id);
      notify(
        "serverRequest/resolved",
        { threadId, requestId: id },
        undefined,
        threadId,
      );
      status(threadId, null);
    } else if (method === "web/preferences/get")
      send({ palette: theme, colorScheme: scheme });
    else if (method === "thread/list") {
      const rows = params.sectionId ? [records[0]] : records;
      send({
        data: rows.filter(
          (r) =>
            !params.sourceKinds?.length ||
            params.sourceKinds.includes(r.source),
        ),
        nextCursor: null,
      });
    } else if (method === "thread/turns/list") {
      const turns = (history.get(params.threadId) ?? []).slice().reverse();
      const offset = Number(params.cursor) || 0;
      const next = offset + params.limit;
      send({
        data: turns.slice(offset, next),
        nextCursor: next < turns.length ? String(next) : null,
      });
    } else if (method === "thread/items/list") {
      const turn = history
        .get(params.threadId)
        ?.find((t) => t.id === params.turnId);
      send({
        data: (turn?.items ?? [])
          .slice()
          .reverse()
          .map((item) => ({ item })),
        nextCursor: null,
      });
      previewed.add(params.threadId);
      if (records.every((row) => previewed.has(row.id))) previewsReady();
    } else if (method === "turn/start" && params.threadId === idle) {
      const answer = params.input[0].text;
      assert(
        answer.includes("request_user_input_async") &&
          answer.includes("which-regions"),
      );
      const n = history.get(idle).length;
      const t = { id: `answer-${n}`, status: "inProgress", items: [] };
      send({ turn: t });
      notify("turn/started", { threadId: idle, turn: t });
      const item = {
        type: "userMessage",
        id: `reply-${n}`,
        content: [{ type: "text", text: answer }],
      };
      t.items.push(item);
      notify("item/completed", { threadId: idle, turnId: t.id, item });
      t.status = "completed";
      history.get(idle).push(t);
      records.find((r) => r.id === idle).updatedAt++;
      notify("turn/completed", { threadId: idle, turn: t });
      notify("thread/status/changed", {
        threadId: idle,
        status: { type: "idle" },
      });
    } else if (method === "thread/unsubscribe") {
      if (peers.get(peer) === params.threadId) peers.set(peer, null);
      send({});
    } else if (method === "thread/resume" || method === "thread/read") {
      if (method === "thread/resume") peers.set(peer, params.threadId);
      const thread = records.find((r) => r.id === params.threadId);
      send({
        thread,
        initialTurnsPage: {
          data: history.get(thread.id).slice().reverse(),
          nextCursor: null,
        },
      });
    } else return false;
    return true;
  });
  function archive(id) {
    records.splice(records.findIndex(row => row.id === id), 1);
    notify("thread/archived", { threadId: id });
  }
  return { setup, status, request, archive, responses, historyCalls, searches, initialPreviews };
}
const row = (p, id) => p.locator(`.session-row[data-thread-id="${id}"]`);
async function state(p, id, kind) {
  const labels = {
    input: "Needs input",
    approval: "Approval",
    working: "Working",
    idle: "Idle",
    error: "Error",
  };
  await p.waitForFunction(
    ({ id, kind, label }) => {
      const el = document.querySelector(`.session-row[data-thread-id="${id}"]`);
      return (
        el &&
        el.dataset.attention ===
          (["input", "approval"].includes(kind) ? kind : undefined) &&
        el.querySelector(".pill")?.dataset.status === kind &&
        el.querySelector(".pill")?.textContent === label
      );
    },
    { id, kind, label: labels[kind] },
  );
}
async function cue(p, id) {
  const q = row(p, id);
  const r = await q.evaluate((n) => {
    const rail = getComputedStyle(n, "::before"),
      bg = getComputedStyle(n).backgroundColor,
      pill = n.querySelector(".pill"),
      chip = getComputedStyle(pill),
      rect = n.getBoundingClientRect();
    return {
      railWidth: parseFloat(rail.width),
      railColor: rail.backgroundColor,
      scheme: rail.color,
      railAnimations: rail.animationName,
      chipAnimated: getComputedStyle(pill, "::before").animationName,
      background: bg,
      badge: chip.backgroundColor,
      text: chip.color,
      height: rect.height,
    };
  });
  assert.equal(r.railWidth, 3);
  assert.equal(r.railAnimations, "none");
  assert.equal(r.chipAnimated, "none");
  assert.notEqual(r.background, "rgba(0, 0, 0, 0)");
  return r;
}
async function review(browser, width, capture = async () => {}) {
  const mobile = width < 700,
    catalog = await browser.newContext({
      viewport: { width, height: mobile ? 780 : 820 },
      isMobile: mobile,
      hasTouch: mobile,
      colorScheme: "dark",
    }),
    other = await browser.newContext({
      viewport: { width: 1300, height: 820 },
    });
  try {
    const host = sample();
    await host.setup(catalog);
    await host.setup(other);
    const p = await catalog.newPage(),
      q = await other.newPage(),
      a = await other.newPage();
    for (const page of [p, q, a]) {
      page.setDefaultTimeout(6000);
      await page.clock.setFixedTime(new Date("2026-05-29T12:00:00Z"));
    }
    await Promise.all([
      p.goto(origin + "/#token=field"),
      q.goto(`${origin}/?thread=${question}#token=field`),
      a.goto(`${origin}/?thread=${approval}#token=field`),
    ]);
    await row(p, question).waitFor();
    await state(p, question, "working");
    await state(p, approval, "working");
    await state(p, idle, "idle");
    await state(p, failed, "error");
    const heights = await p.evaluate(
      (ids) =>
        ids.map(
          (id) =>
            document
              .querySelector(`.session-row[data-thread-id="${id}"]`)
              .getBoundingClientRect().height,
        ),
      [question, approval],
    );
    host.status(question, "waitingOnUserInput");
    host.status(approval, "waitingOnApproval");
    await state(p, question, "input");
    await state(p, approval, "approval");
    await state(p, working, "working");
    const qCue = await cue(p, question),
      aCue = await cue(p, approval);
    assert.notEqual(qCue.badge, aCue.badge);
    assert.notEqual(qCue.railColor, aCue.railColor);
    assert.equal(qCue.height, heights[0]);
    assert.equal(aCue.height, heights[1]);
    await capture(p, "mixed");
    if (mobile) await p.locator("#select-sessions").tap();
    const select = (loc) =>
      mobile ? loc.tap() : loc.click({ modifiers: ["Control"] });
    await select(row(p, question));
    await select(row(p, approval));
    for (const id of [question, approval]) {
      assert.equal(await row(p, id).getAttribute("aria-pressed"), "true");
      assert.equal(
        (await cue(p, id)).railColor,
        id === question ? qCue.railColor : aCue.railColor,
      );
    }
    await p.locator("#refresh").click();
    await state(p, question, "input");
    assert.equal(await row(p, question).getAttribute("aria-pressed"), "true");
    await p.locator("#clear-session-selection").click();
    if (!mobile) {
      await row(p, question).hover();
      assert.equal((await cue(p, question)).railColor, qCue.railColor);
      await row(p, question).click();
      await p
        .locator(
          `.session-row[data-thread-id="${question}"][aria-current="true"]`,
        )
        .waitFor();
      await state(p, question, "input");
      assert.equal((await cue(p, question)).railColor, qCue.railColor);
      await row(p, approval).hover();
      assert.equal((await cue(p, approval)).railColor, aCue.railColor);
      await p.locator("#back").click();
      await p.waitForFunction(
        () => !new URL(location.href).searchParams.has("thread"),
      );
    }
    await p.locator('#filters [data-filter="attention"]').click();
    await row(p, question).waitFor();
    await row(p, approval).waitFor();
    await row(p, working).waitFor({ state: "hidden" });
    await row(p, idle).waitFor({ state: "hidden" });
    await row(p, failed).waitFor();
    assert.equal(await row(p, failed).getAttribute("data-attention"), null);
    host.request(question, 501, "item/tool/requestUserInput", {
      questions: [
        {
          id: "format",
          header: "Report",
          question: "Which report format should we use?",
          options: [
            { label: "Table", description: "One row per region." },
            { label: "Summary", description: "Compare the totals." },
          ],
        },
        {
          id: "cutoff",
          header: "Schedule",
          question: "When should the cutoff apply?",
          options: [
            { label: "Noon", description: "Use twelve o’clock." },
            { label: "Evening", description: "Use the end of the day." },
          ],
        },
      ],
    });
    const fc = q.locator(".feedback-request");
    const preview = row(q, question).locator(".row-question");
    await assert.doesNotReject(
      preview.getByText(/Which report format should we use/).waitFor(),
      "A selected session must show its delivered blocking prompt in the catalog",
    );
    assert.equal(await row(p, question).locator(".row-question").count(), 0);
    await fc.getByRole("radio", { name: /Table/ }).check();
    await fc.getByRole("button", { name: "Next", exact: true }).click();
    await fc.getByRole("radio", { name: /Noon/ }).check();
    await fc
      .getByRole("button", { name: "Submit answers", exact: true })
      .click();
    await preview.waitFor({ state: "detached" });
    await row(p, question).waitFor({ state: "hidden" });
    await state(p, approval, "approval");
    host.request(approval, 502, "item/commandExecution/requestApproval", {
      command: "python check_report.py",
      availableDecisions: ["accept", "decline"],
    });
    await a.getByRole("button", { name: "Deny", exact: true }).click();
    await row(p, approval).waitFor({ state: "hidden" });
    await row(p, failed).waitFor();
    assert.deepEqual(
      host.responses.map((r) => r.threadId),
      [question, approval],
    );
    await p.locator('#filters [data-filter="all"]').click();
    await state(p, question, "working");
    await state(p, approval, "working");
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      0,
    );
  } finally {
    await catalog.close();
    await other.close();
  }
}
async function jumpToEarliest(browser, width) {
  const host = sample("aurora", "dark", true, ["/recent", "/recent", "/recent", "/archive"], 1700000000000);
  const p = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width === 320, isMobile: width === 320 });
  try {
    await host.setup(p);
    await p.goto(origin + "/#token=sample");
    const target = row(p, idle);
    await target.waitFor();
    host.status(approval, "waitingOnApproval");
    await p.locator('[data-filter="attention"]').click();
    await p.locator("#grouping").selectOption("directory");
    const jump = p.getByRole("button", { name: "Go to earliest known decision" });
    await jump.waitFor();
    const group = p.locator('.group-toggle[data-group="directory//archive"]');
    await group.click();
    await target.waitFor({ state: "hidden" });
    if (width === 320) await jump.tap(); else await jump.press("Enter");
    await target.waitFor();
    assert(await target.evaluate((el) => el === document.activeElement));
    assert(await target.evaluate((el) => getComputedStyle(el).outlineStyle === "solid"));
    assert.equal(await p.locator("#grouping").inputValue(), "directory");
    assert.equal(await p.locator("#decision-inbox[open]").count(), 0);
    await jump.focus();
    await target.waitFor({ state: "hidden" });
    assert(!(await target.evaluate((el) => el.classList.contains("decision-jump-target"))));
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    const center = await jump.boundingBox();
    await p.mouse.move(center.x + center.width / 2, center.y + center.height / 2);
    await p.mouse.down();
    await p.locator("#query").focus();
    await p.mouse.up();
    assert(await p.locator("#query").evaluate((el) => el === document.activeElement));
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    await jump.click();
    await target.waitFor();
    assert(await target.evaluate((el) => el === document.activeElement));
    await p.locator("#query").fill("Approve the report check");
    await jump.waitFor({ state: "hidden" });
    assert.deepEqual(host.responses, []);
    assert(!host.historyCalls.includes("thread/resume"));
  } finally {
    await p.close();
  }
}

async function searchDeliveredQuestion(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 820 }, isMobile: width === 320, hasTouch: width === 320,
  });
  try {
    page.setDefaultTimeout(6000);
    const time = new Date("2026-05-29T12:00:00Z");
    await page.clock.install({ time });
    const host = sample();
    await host.setup(page);
    await page.goto(`${origin}/?thread=${question}#token=fixture`);
    // The five initial previews each read the one turn and item page in this fixture.
    await host.initialPreviews;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.runFor(60);
    await page.locator("#conversation-title").getByText(names[0], { exact: true }).waitFor();
    host.request(question, 501, "item/tool/requestUserInput", {
      questions: [{
        id: "cutoff", header: "Schedule", question: "When should the cutoff apply?",
        options: [{ label: "Noon", description: "Use noon." }, { label: "Evening", description: "Use evening." }],
      }],
    });
    const matches = (container) => container.locator("mark").getByText("cutoff", { exact: true });
    await page.clock.runFor(60);
    await page.locator(".feedback-request").getByRole("radio", { name: /Noon/ }).waitFor();
    const before = [...host.historyCalls];
    if (width > 760) {
      await page.locator("#query").fill("cutoff");
      await page.clock.runFor(60);
      await matches(row(page, question).locator(".row-question")).waitFor();
      await page.locator("#query").fill("");
      await page.clock.runFor(60);
    }
    const openFinder = () => width === 320
      ? page.getByRole("button", { name: "Switch sessions", exact: true }).tap()
      : page.keyboard.press("Control+k");
    await openFinder();
    const finder = page.locator("#navigator[open]");
    await finder.getByText("Loading search…", { exact: true }).waitFor({ state: "hidden" });
    await finder.getByRole("combobox").fill("cutoff");
    await page.clock.runFor(300);
    await matches(finder.getByRole("option").filter({ hasText: names[0] })).waitFor();
    assert.deepEqual(host.searches, ["cutoff"]);
    await page.keyboard.press("Escape");
    assert.deepEqual(host.historyCalls, before);

    // Explicitly opening a result is a separate action which must reach session history.
    await openFinder();
    await finder.getByRole("combobox").fill(names[2]);
    await page.clock.runFor(300);
    const result = finder.getByRole("option").filter({ hasText: names[2] });
    if (width === 320) await result.tap();
    else await result.press("Enter");
    await page.clock.runFor(60);
    await page.getByRole("heading", { name: names[2], exact: true }).waitFor();
    assert(host.historyCalls.slice(before.length).includes("thread/resume"));
  } finally {
    await page.close();
  }
}

async function previewQuestions(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 840 }, isMobile: width === 320, hasTouch: width === 320,
  });
  const other = await browser.newPage();
  try {
    const host = sample("github", "light", true);
    await host.setup(page);
    await host.setup(other);
    await page.goto(origin + "/#token=field");
    await state(page, idle, "input");
    const first = "Which regions should the report include?";
    const second = "Which period should it cover?";
    const owner = row(page, idle);
    const preview = page.locator("#catalog-preview");
    const pending = preview.getByRole("region", { name: "Pending questions" });
    const titles = pending.getByRole("listitem");
    const filter = page.locator('#filters [data-filter="attention"]');
    if (await filter.isVisible()) await filter.click();
    else await page.locator("#more-filters").selectOption("attention");
    const reads = host.historyCalls.length;
    if (width === 320) {
      await page.locator(`#session-entry-${idle} .row-more`).tap();
      await page.getByRole("menuitem", { name: "Preview session", exact: true }).tap();
    } else await owner.press("p");
    await pending.waitFor();
    assert.deepEqual(await titles.allTextContents(), [first, second]);
    assert.deepEqual(await pending.getByRole("button").evaluateAll(
      buttons => buttons.map(button => button.getAttribute("aria-label")),
    ), [`Review ${first}`, `Review ${second}`]);
    assert.equal(await pending.locator("input, textarea, select").count(), 0);
    assert.equal(await preview.locator("#catalog-preview-reply").innerText(), "Checking the remaining reports.");
    assert.equal(host.historyCalls.length, reads);
    await preview.press("Escape");
    const all = page.locator('#filters [data-filter="all"]');
    if (await all.isVisible()) await all.click();
    else await page.locator("#more-filters").selectOption("all");
    await state(page, idle, "input");
    if (width === 320) await page.locator("#select-sessions").tap();
    for (const id of [failed, idle]) {
      if (width === 320) await row(page, id).tap();
      else await row(page, id).click({ modifiers: ["Control"] });
    }
    await page.locator("#selection-actions").click();
    await page.getByRole("menuitem", { name: "Preview selected sessions" }).click();
    await preview.getByRole("heading", { name: "Selected sessions" }).waitFor();
    await pending.waitFor();
    assert.deepEqual(await titles.allTextContents(), [first, second]);
    await preview.getByRole("button", { name: "Next session" }).click();
    assert(await pending.isHidden());
    assert.equal(await preview.locator("#catalog-preview-questions li").count(), 0);
    await preview.getByRole("button", { name: "Previous session" }).click();
    await pending.waitFor();
    await other.goto(`${origin}/?thread=${idle}#token=field`);
    for (const [question, option] of [[first, "Both regions"], [second, "Month"]]) {
      const form = other.locator(".feedback-request").filter({ hasText: question });
      await form.getByRole("radio", { name: option, exact: true }).check();
      await form.getByRole("button", { name: "Submit answer", exact: true }).click();
      await preview.getByText(question, { exact: true }).waitFor({ state: "detached" });
      if (question === first) {
        await pending.getByText(second, { exact: true }).waitFor();
        assert.deepEqual(await titles.allTextContents(), [second]);
      }
    }
    assert(await preview.isVisible());
    assert(await pending.isHidden());
    assert(!new URL(page.url()).searchParams.has("thread"));
    assert.equal(await page.locator("#session-selection-count").textContent(), "2 selected");
  } finally {
    await page.close();
    await other.close();
  }
}

async function unresolvedAsync(browser) {
  const catalog = await browser.newContext(),
    reader = await browser.newContext();
  try {
    const host = sample("github", "light", true);
    host.status(failed, null);
    await host.setup(catalog);
    await host.setup(reader);
    const p = await catalog.newPage(),
      other = await reader.newPage();
    p.setDefaultTimeout(6000);
    other.setDefaultTimeout(6000);
    await p.goto(origin + "/#token=field");
    await state(p, idle, "input");
    const icon = p.locator('head link[rel="icon"]');
    const attention = await icon.getAttribute("data-attention");
    assert.match(attention ?? "", /^data:image\/svg\+xml,/);
    assert.equal(await icon.getAttribute("href"), attention);
    await p.reload();
    await state(p, idle, "input");
    assert(!new URL(p.url()).searchParams.has("thread"));
    const owner = row(p, idle);
    const preview = owner.locator(".snippet-line").filter({
      has: p.getByText("Question", { exact: true }),
    });
    await assert.doesNotReject(
      preview.getByText(/Which regions should the report include/).waitFor(),
      "An unanswered question should be visible in the session list",
    );
    const calls = [...host.historyCalls];
    const query = p.locator("#query");
    await query.fill("period");
    await preview
      .locator("mark")
      .getByText("period", { exact: true })
      .waitFor();
    assert.equal(await p.locator(".session-row").count(), 1);
    await query.fill("");
    await p.keyboard.press("Control+k");
    const finder = p.locator("#navigator[open]");
    await finder.getByRole("combobox").fill("period");
    const match = finder.getByRole("option").filter({ hasText: names[3] });
    await match.locator("mark").getByText("period", { exact: true }).waitFor();
    await p.keyboard.press("Escape");
    assert.deepEqual(host.historyCalls, calls);
    assert(!new URL(p.url()).searchParams.has("thread"));
    await other.goto(`${origin}/?thread=${idle}#token=field`);
    await other.locator('#thread-status .pill[data-status="idle"]').waitFor();
    await query.fill("regions");
    await preview
      .locator("mark")
      .getByText("regions", { exact: true })
      .waitFor();
    const feedback = other
      .locator(".feedback-request")
      .filter({ hasText: "Which regions" });
    await feedback
      .getByRole("radio", { name: "Both regions", exact: true })
      .check();
    await feedback
      .getByRole("button", { name: "Submit answer", exact: true })
      .click();
    await other
      .locator(".question-answer")
      .getByText("Both regions", { exact: true })
      .waitFor();
    await owner.waitFor({ state: "detached" });
    assert.equal(await query.inputValue(), "regions");
    await query.fill("");
    await state(p, idle, "input");
    await p.reload();
    await state(p, idle, "input");
    await preview.getByText(/Which period should it cover/).waitFor();
    const remaining = other
      .locator(".feedback-request")
      .filter({ hasText: "Which period" });
    await remaining.getByRole("radio", { name: "Month", exact: true }).check();
    await remaining
      .getByRole("button", { name: "Submit answer", exact: true })
      .click();
    await state(p, idle, "idle");
    await p.waitForFunction((marked) =>
      document.querySelector('head link[rel="icon"]').getAttribute("href") !== marked, attention);
    await preview.waitFor({ state: "detached" });
    await p.reload();
    await state(p, idle, "idle");
  } finally {
    await reader.close();
    await catalog.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const w of [1320, 320]) {
        await review(b, w);
        await jumpToEarliest(b, w);
        await searchDeliveredQuestion(b, w);
        await previewQuestions(b, w);
      }
      await unresolvedAsync(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { review, sample, ids, unresolvedAsync, previewQuestions };

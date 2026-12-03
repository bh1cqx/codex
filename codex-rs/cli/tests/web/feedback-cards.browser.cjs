const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const tid = "00000000-0000-4000-8000-000000000323",
  turnId = "sample-turn";
const prompts = [
  {
    title: "Which pages should the sample report include?",
    options: ["All sections", "The summary only"],
  },
  {
    title: "Who should review the draft?",
    options: ["The reporting team", "Both teams"],
  },
];
const sourceItem = {
  id: "sample-ask",
  type: "agentMessage",
  delivery: "async",
  phase: "final_answer",
  text: prompts
    .map((q) => [q.title, ...q.options.map((v) => "- " + v)].join("\n"))
    .join("\n\n"),
  questions: prompts,
};
const tex = (id, value) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text: value }],
});
function envelope(index, answer) {
  return (
    "<send_user_message_question_reply>\n" +
    JSON.stringify([
      {
        answer,
        question: prompts[index].title,
        questionItemId: JSON.stringify([
          "request_user_input_async",
          sourceItem.id,
          index,
        ]),
      },
    ]) +
    "\n</send_user_message_question_reply>"
  );
}
function host() {
  const peers = new Set(),
    writes = [],
    responses = [],
    turns = [
      {
        id: turnId,
        status: "completed",
        items: [
          tex("request", "Prepare the sample report and confirm two details."),
          sourceItem,
        ],
      },
    ];
  let next = 0;
  const emit = (method, params, requestId) => {
    for (const p of peers)
      p.send(
        JSON.stringify({
          method,
          params,
          ...(requestId == null ? {} : { id: requestId }),
        }),
      );
  };
  function echo(text) {
    const name = "reply-" + ++next,
      turn = { id: name, status: "inProgress", items: [] },
      item = tex("answer-" + next, text);
    emit("turn/started", { threadId: tid, turn });
    emit("item/completed", { threadId: tid, turnId: name, item });
    turn.items = [item];
    turn.status = "completed";
    turns.push(turn);
    emit("turn/completed", { threadId: tid, turn });
  }
  return {
    writes,
    responses,
    echo,
    emit,
    pending(method, params, n) {
      emit(method, { threadId: tid, turnId, ...params }, n);
    },
    setup: fixture([tid], ({ id, peer, method, params, response }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (!method) {
        responses.push({ id, response });
        emit("serverRequest/resolved", { threadId: tid, requestId: id });
        return true;
      }
      if (method === "web/preferences/get")
        send({ colorScheme: "dark", palette: "codex" });
      else if (method === "thread/resume" || method === "thread/read")
        send({
          thread: {
            id: tid,
            name: "Sample report review",
            cwd: "/workspace/reports",
            model: "gpt-5.4",
            historyMode: "paginated",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          model: "gpt-5.4",
          initialTurnsPage: { data: [...turns].reverse(), nextCursor: null },
        });
      else if (method === "turn/start" || method === "turn/steer") {
        writes.push({ method, params });
        send({
          turn: { id: "reply-" + (next + 1), status: "inProgress", items: [] },
        });
        echo(params.input[0].text);
      } else return false;
      return true;
    }),
  };
}
async function open(browser, width, state = host()) {
  const phone = width < 761,
    ctx = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: phone,
      hasTouch: phone,
      deviceScaleFactor: 1,
      colorScheme: "dark",
      locale: "en-US",
      timezoneId: "UTC",
    });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5500);
  await state.setup(page);
  await page.goto(`${origin}/?thread=${tid}#token=test`);
  await page.locator('[data-item-id="sample-ask"]').waitFor();
  return { ctx, page, state };
}
const card = (page, prompt) =>
  page
    .getByRole("form", { name: "Feedback", exact: true })
    .filter({ hasText: prompt });
async function checkBounds(form, mobile) {
  const bounds = await form.evaluate((el) => {
    const rect = el.getBoundingClientRect(),
      prompt = el
        .querySelector("fieldset:not([hidden]) legend")
        .getBoundingClientRect();
    const options = [
      ...el.querySelectorAll("fieldset:not([hidden]) label"),
    ].map((n) => n.getBoundingClientRect());
    return {
      width: rect.width,
      overflow: el.scrollWidth - el.clientWidth,
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      options: options.map((r) => ({
        height: r.height,
        inside: r.left >= rect.left && r.right <= rect.right + 1,
        below: r.top >= prompt.bottom - 1,
        width: r.width,
      })),
    };
  });
  assert(bounds.overflow <= 1 && bounds.documentOverflow <= 1);
  for (const opt of bounds.options) {
    assert(opt.inside && opt.below && opt.width >= bounds.width * 0.7);
    if (mobile) assert(opt.height >= 44);
  }
}
async function check(browser, width) {
  const s = host(),
    { ctx, page: p } = await open(browser, width, s),
    watch = await open(browser, 390, s);
  const mobile = width < 761;
  try {
    const obs = watch.page,
      first = card(p, prompts[0].title),
      second = card(p, prompts[1].title),
      action = (n) => (mobile ? n.tap() : n.click());
    await first.waitFor();
    await second.waitFor();
    await card(obs, prompts[1].title).waitFor();
    await checkBounds(first, mobile);
    assert.equal(
      await first.locator(".question-position").textContent(),
      "1/2",
    );
    assert.equal(
      await second.locator(".question-position").textContent(),
      "2/2",
    );
    const draft = p.locator("#message");
    await draft.fill("Keep this report draft.");
    await obs.locator("#message").fill("Observer notes.");
    const submit = (f) =>
      f.getByRole("button", { name: "Submit answer", exact: true });
    assert(await submit(first).isDisabled());
    assert.equal(await first.locator("input:checked").count(), 0);
    const named = first.getByRole("radio", {
      name: "All sections",
      exact: true,
    });
    await named.focus();
    await p.keyboard.press("Space");
    assert(await named.isChecked());
    await p.keyboard.press("ArrowDown");
    assert(
      await first
        .getByRole("radio", { name: "The summary only", exact: true })
        .isChecked(),
    );
    const other = second.getByRole("radio", { name: "Other", exact: true });
    await action(other);
    const field = second.getByRole("textbox", {
      name: "Your own answer",
      exact: true,
    });
    await field.fill("Keep the report editors in the review.");
    const observerFirst = card(obs, prompts[0].title);
    await observerFirst
      .getByRole("radio", { name: "Other", exact: true })
      .check();
    await observerFirst
      .getByRole("textbox", { name: "Your own answer" })
      .fill("Unsent observer suggestion.");
    if (mobile) {
      await action(second.getByRole("button", { name: "Collapse question" }));
      assert(!(await field.isVisible()));
      await action(second.getByRole("button", { name: "Expand question" }));
      assert.equal(
        await field.inputValue(),
        "Keep the report editors in the review.",
      );
      await field.focus();
    }
    s.emit("thread/tokenUsage/updated", {
      threadId: tid,
      turnId,
      tokenUsage: {
        last: { totalTokens: 14000 },
        total: { totalTokens: 20000 },
        modelContextWindow: 24576,
      },
    });
    assert.equal(
      await field.inputValue(),
      "Keep the report editors in the review.",
    );
    assert(await field.evaluate((n) => n === document.activeElement));
    assert.equal(await draft.inputValue(), "Keep this report draft.");
    await action(submit(first));
    await p
      .locator(".question-answer")
      .getByText("The summary only", { exact: true })
      .waitFor();
    await obs
      .locator(".question-answer")
      .getByText("The summary only", { exact: true })
      .waitFor();
    assert(!(await observerFirst.isVisible()));
    assert(
      !(await obs.locator("#messages").innerText()).includes(
        "Unsent observer suggestion.",
      ),
    );
    assert.equal(s.writes.length, 1);
    assert.equal(s.writes[0].params.threadId, tid);
    assert.equal(
      s.writes[0].params.input[0].text,
      envelope(0, "The summary only"),
    );
    assert.equal(
      await field.inputValue(),
      "Keep the report editors in the review.",
    );
    await action(submit(second));
    await p
      .locator(".question-answer")
      .getByText("Keep the report editors in the review.", { exact: true })
      .waitFor();
    await card(obs, prompts[1].title).waitFor({ state: "detached" });
    assert.equal(
      s.writes[1].params.input[0].text,
      envelope(1, "Keep the report editors in the review."),
    );
    assert.equal(await obs.locator("#message").inputValue(), "Observer notes.");
    await p.reload();
    await p
      .locator(".question-answer")
      .getByText("Keep the report editors in the review.", { exact: true })
      .waitFor();
    assert.equal(await draft.inputValue(), "Keep this report draft.");
    const syncTitle = "Choose a format for the report.";
    s.pending(
      "item/tool/requestUserInput",
      {
        itemId: "sync",
        questions: [
          {
            id: "format",
            question: syncTitle,
            header: "Format",
            isOther: true,
            options: [
              { label: "Table", description: "Use a row for each sample." },
              {
                label: "Paragraph",
                description: "Explain the results in order.",
              },
            ],
          },
          {
            id: "note",
            question: "What note should accompany the sample?",
            header: "Note",
            options: [],
          },
        ],
      },
      71,
    );
    const live = p
      .locator("#requests")
      .getByRole("form", { name: "Feedback", exact: true });
    await live.waitFor();
    await live
      .getByText("Use a row for each sample.", { exact: true })
      .waitFor();
    const next = live.getByRole("button", { name: "Next", exact: true });
    assert(await next.isDisabled());
    await action(live.getByRole("radio", { name: /^Table/ }));
    await action(next);
    const text = live.getByRole("textbox");
    await text.fill("Reviewed two samples.");
    await action(live.getByRole("button", { name: "Back", exact: true }));
    assert(await live.getByRole("radio", { name: /^Table/ }).isChecked());
    await action(next);
    assert.equal(await text.inputValue(), "Reviewed two samples.");
    await action(
      live.getByRole("button", { name: "Submit answers", exact: true }),
    );
    await card(obs, syncTitle).waitFor({ state: "detached" });
    assert.deepEqual(s.responses.at(-1), {
      id: 71,
      response: {
        answers: {
          format: { answers: ["Table"] },
          note: { answers: ["Reviewed two samples."] },
        },
      },
    });
    const offer = {
      itemId: "allow-test",
      command: "wc -l samples.txt",
      cwd: "/workspace/reports",
      reason: "Count the lines in the sample report.",
      availableDecisions: ["accept", "decline"],
    };
    s.pending("item/commandExecution/requestApproval", offer, 72);
    const approval = p.locator("#requests .approval-request"),
      observerApproval = obs.locator("#requests .approval-request");
    await approval.waitFor();
    await observerApproval.waitFor();
    const deny = observerApproval.getByRole("button", {
      name: "Deny",
      exact: true,
    });
    await deny.focus();
    await obs.keyboard.press("Enter");
    await approval.waitFor({ state: "detached" });
    assert.deepEqual(s.responses.at(-1), {
      id: 72,
      response: { decision: "decline" },
    });
    assert.equal(await draft.inputValue(), "Keep this report draft.");
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      0,
    );
  } finally {
    await Promise.all([ctx.close(), watch.ctx.close()]);
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium,
      browser = await engine.launch(
        engine === chromium
          ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
          : {},
      );
    try {
      for (const w of [320, 390, 1280]) await check(browser, w);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { host, open, prompts, card };

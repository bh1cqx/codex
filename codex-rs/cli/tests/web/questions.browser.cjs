const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000323";
const page = (data, nextCursor = null) => ({ data, nextCursor });
const text = (id, value) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text: value }],
});
const answer = (id, value, question = "Where?") =>
  text(
    id,
    "<send_user_message_question_reply>" +
      JSON.stringify([
        {
          questionItemId: JSON.stringify([
            "request_user_input_async",
            "ask",
            0,
          ]),
          question,
          answer: value,
        },
      ]) +
      "</send_user_message_question_reply>",
  );
const ask = {
  id: "ask",
  type: "agentMessage",
  phase: "final_answer",
  delivery: "async",
  questions: [{ title: "Where?", options: ["Here", "Elsewhere"] }],
  text: "Where?\n- Here\n- Elsewhere",
};

async function verify(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1260, height: 780 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const p = await context.newPage();
    let peer,
      older,
      selectedResponse,
      history = [];
    const original = { id: "t1", status: "completed", items: [ask] };
    const result = {
      id: "t2",
      status: "completed",
      items: [
        answer("r", "Elsewhere"),
        text("separate", "Unrelated message stays visible."),
      ],
    };
    const row = {
      id: threadId,
      name: "Questions",
      cwd: "/fixture",
      historyMode: "paginated",
      canAcceptDirectInput: true,
      status: { type: "idle" },
    };
    await fixture([threadId], (q) => {
      peer = q.peer;
      if (!q.method) {
        selectedResponse = q;
        return true;
      }
      let response;
      if (q.method === "thread/resume")
        response = {
          thread: row,
          initialTurnsPage: history.length
            ? page(history)
            : page([result], "old"),
        };
      else if (q.method === "thread/turns/list" && q.params.cursor === "old") {
        older = q;
        return true;
      } else if (q.method === "thread/read") response = { thread: row };
      else return false;
      peer.send(JSON.stringify({ id: q.id, result: response }));
      return true;
    })(p);
    await p.goto(`${origin}/?view=session&thread=${threadId}#token=test`);
    const messages = p.locator("#messages");
    await messages
      .locator('[data-item-id="r"] .question-answer')
      .getByText("Elsewhere", { exact: true })
      .waitFor();
    const unpaired = messages.locator(
      '[data-item-id="r"] .transcript-question',
    );
    await unpaired.getByText("Question", { exact: true }).waitFor();
    await unpaired.getByText("Answer", { exact: true }).waitFor();
    await p.locator("#open-turn-outline").click();
    const outline = p.locator("#navigator[open]");
    await outline.locator("#navigator-search").fill("Elsewhere");
    await outline.getByRole("option", { name: /Elsewhere/ }).click();
    await outline.waitFor({ state: "hidden" });
    assert(await unpaired.locator(".question-answer").evaluate(answer => {
      const [hit] = CSS.highlights?.get("conversation-find") ?? [];
      return hit?.toString() === "Elsewhere" && answer.contains(hit.startContainer);
    }));
    const copied = await unpaired.evaluate(async (box) => {
      const { selectionMarkdown } = await import("/copy-markdown.js");
      const range = document.createRange();
      range.selectNodeContents(box);
      return selectionMarkdown(box, range);
    });
    assert.equal(copied, "Question\n\nWhere?\n\nAnswer\n\nElsewhere");
    await messages
      .getByText("Unrelated message stays visible.", { exact: true })
      .waitFor();
    assert.ok(older);
    peer.send(JSON.stringify({ id: older.id, result: page([original]) }));
    const source = messages.locator('[data-item-id="ask"]');
    await source
      .locator(".question-answer")
      .getByText("Elsewhere", { exact: true })
      .waitFor();
    assert.equal(await messages.locator(".question-answer").count(), 1);
    assert.equal(await messages.locator('[data-item-id="r"]').count(), 0);
    assert.equal(
      await messages.getByText("Where?", { exact: true }).count(),
      1,
    );
    assert.equal(
      await messages
        .getByText("Unrelated message stays visible.", { exact: true })
        .count(),
      1,
    );
    result.items[0].content.push({
      type: "mention",
      name: "Fixture document",
      path: "/fixture/notes.md",
    });
    history = [result, original];
    await p.reload();
    await source
      .locator(".question-answer")
      .getByText("Elsewhere", { exact: true })
      .waitFor();
    await messages
      .locator('[data-item-id="r"]')
      .getByText("Fixture document", { exact: true })
      .waitFor();
    assert.equal(await messages.locator(".question-answer").count(), 1);
    const send = (method, params, id) =>
      peer.send(JSON.stringify({ method, params, id }));
    const scope = { threadId, turnId: "live" };
    send("turn/started", {
      threadId,
      turn: {
        id: "live",
        status: "inProgress",
        items: [text("anchor", "Before the question.")],
      },
    });
    send(
      "item/tool/requestUserInput",
      {
        ...scope,
        itemId: "synchronous",
        questions: [
          {
            id: "location",
            question: "Where next?",
            options: [{ label: "Left" }, { label: "Right" }],
          },
          { id: "pw", question: "Password?", isSecret: true },
        ],
      },
      71,
    );
    assert.equal(await messages.getByText("Where next?", { exact: true }).count(), 0);
    const form = p.locator("#requests form");
    await form.getByText("Question", { exact: true }).waitFor();
    await form
      .getByRole("group", { name: "Where next?", exact: true })
      .getByText("Your answer", { exact: true })
      .waitFor();
    await form.getByLabel("Left", { exact: true }).check();
    await form.getByRole("button", { name: "Next", exact: true }).click();
    await form
      .locator('input[type="password"]')
      .fill("never-show-this-fixture");
    await form.locator('button[type="submit"]').click();
    const paired = (prompt) =>
      messages.locator(".transcript-question").filter({
        has: p.getByText(prompt, { exact: true }),
      });
    const chosen = paired("Where next?");
    const secret = paired("Password?");
    await chosen.getByText("Submitted answer", { exact: true }).waitFor();
    send("hook/completed", {
      ...scope,
      run: { id: "before-answer", eventName: "preToolUse", status: "failed", entries: [] },
    });
    send("item/completed", { ...scope, item: text("follow-on", "After the question.") });
    await messages.getByText("After the question.", { exact: true }).waitFor();
    const sequence = await messages.locator(
      '[data-item-id="anchor"], [data-item-id="before-answer"], .transcript-question, [data-item-id="follow-on"]',
    ).evaluateAll(nodes => nodes.map(node =>
      node.dataset.itemId ?? node.querySelector(".question-prompt")?.textContent
    ));
    const anchor = sequence.indexOf("anchor");
    assert.deepEqual(sequence.slice(anchor, anchor + 5),
      ["anchor", "before-answer", "Where next?", "Password?", "follow-on"]);
    assert.equal(await chosen.locator(".question-answer").innerText(), "Left");
    assert.ok(selectedResponse);
    send("serverRequest/resolved", { threadId, requestId: 71 });
    await secret.getByText("Resolved", { exact: true }).waitFor();
    await secret.getByText("Status", { exact: true }).waitFor();
    assert.equal(await secret.locator(".question-answer").count(), 0);
    assert.equal(await chosen.locator(".question-answer").innerText(), "Left");
    send("item/completed", {
      ...scope,
      item: {
        id: "synchronous",
        type: "functionCallOutput",
        name: "request_user_input",
        output: JSON.stringify({
          answers: {
            location: { answers: ["Right"] },
            pw: { answers: ["never-show-this-fixture"] },
          },
        }),
      },
    });
    await chosen
      .locator(".question-answer")
      .getByText("Right", { exact: true })
      .waitFor();
    await chosen.getByText("Answer", { exact: true }).waitFor();
    assert.equal(await chosen.getByText("Left", { exact: true }).count(), 0);
    assert.ok(
      !(await p.locator("body").innerHTML()).includes(
        "never-show-this-fixture",
      ),
    );
    assert.ok(
      !(await messages.innerText()).includes(
        "<send_user_message_question_reply>",
      ),
    );
    history = [
      {
        id: "t3",
        status: "completed",
        items: [text("other", "After rollback."), ask],
      },
    ];
    send("thread/reverted", { threadId });
    await messages.getByText("After rollback.", { exact: true }).waitFor();
    assert.equal(await messages.locator(".question-answer").count(), 0);
    assert.equal(
      await messages.getByText("Resolved", { exact: true }).count(),
      0,
    );
    const reasked = messages.getByRole("form", {
      name: "Question",
      exact: true,
    });
    for (const label of ["Here", "Elsewhere", "Other"])
      await reasked.getByRole("radio", { name: label, exact: true }).waitFor();
  } finally {
    await context.close();
  }
}

const longQuestion =
  "When `sample.csv` contains one incomplete sample, how should the reader handle the remaining entries so the reviewer can compare the original and revised totals?";
const longWord = "sample_identifier_".repeat(9);
const options = [
  "Keep the complete entries and list the skipped sample separately.",
  "Wait for all of the entries before calculating the final report.",
  longWord,
];
const prompt = { title: longQuestion, options };
const questions = [
  prompt,
  {
    title: "Which comparison label should the table use?",
    options: [longWord, "Current period"],
  },
];
const recordedAnswer =
  "Keep `original.csv`.\nPreserve the **original** labels.";
const layoutItems = [
  {
    id: "introduction",
    type: "agentMessage",
    text: "I reviewed the entries in `sample.csv`.",
  },
  { ...ask, id: "single", text: "", questions: [prompt] },
  { ...ask, text: "", questions },
  answer("recorded", recordedAnswer, longQuestion),
];

async function checkLayout(browser, width, palette = "codex") {
  const phone = width < 761,
    ctx = await browser.newContext({
      viewport: { width, height: 844 },
      hasTouch: phone,
      isMobile: phone,
      colorScheme: "dark",
    });
  try {
    const p = await ctx.newPage();
    await fixture([threadId], ({ id, peer, method }) => {
      let result;
      if (method === "web/preferences/get")
        result = {
          colorScheme: "dark",
          palette,
          sessionListWidth: 420,
        };
      else if (method === "thread/resume")
        result = {
          thread: {
            id: threadId,
            name: "Review incomplete samples",
            cwd: "/workspace/reader",
            status: { type: "idle" },
            canAcceptDirectInput: false,
          },
          initialTurnsPage: page([
            { id: "review", status: "completed", items: layoutItems },
          ]),
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${threadId}#token=test`);
    const single = p.locator('[data-item-id="single"] .transcript-question'),
      batch = p.locator('[data-item-id="ask"] .transcript-question');
    await single.waitFor();
    assert.equal(await batch.count(), 2);
    for (const row of [single, batch.first(), batch.nth(1)])
      await row.getByText("Question", { exact: true }).waitFor();
    for (const row of [single, batch.nth(1)]) {
      await row.getByText("Suggested answers", { exact: true }).waitFor();
      assert.equal(await row.getByText("Answer", { exact: true }).count(), 0);
    }
    await batch.first().getByText("Answer", { exact: true }).waitFor();
    assert.deepEqual(
      await single.getByRole("listitem").allTextContents(),
      options,
    );
    const choice = batch.first().locator(".question-answer");
    assert.equal(await choice.innerText(), recordedAnswer);
    assert.equal(await choice.locator("code, strong").count(), 0);
    assert.deepEqual(
      await batch.nth(1).getByRole("listitem").allTextContents(),
      questions[1].options,
    );
    const typography = (node) => {
      const { fontFamily, fontSize, lineHeight } = getComputedStyle(node);
      return { fontFamily, fontSize, lineHeight };
    };
    const prose = p.locator('[data-item-id="introduction"] p');
    const bodyType = await prose.evaluate(typography);
    const question = batch.first().locator(".question-prompt");
    assert.deepEqual(await question.evaluate(typography), bodyType);
    assert.deepEqual(await choice.evaluate(typography), bodyType);
    assert(
      (await question.evaluate((el) =>
        Number(getComputedStyle(el).fontWeight),
      )) <= 500,
    );
    const code = question.locator("code");
    assert.equal(await code.textContent(), "sample.csv");
    assert.deepEqual(
      await code.evaluate(typography),
      await prose.locator("code").evaluate(typography),
    );
    for (const row of [single, batch.first(), batch.nth(1)]) {
      const g = await row.evaluate((el) => {
        const label = el
            .querySelector(".question-prompt")
            .getBoundingClientRect(),
          value = el.querySelector(".question-answer, .question-outcome"),
          bounds = value.getBoundingClientRect(),
          r = new Range();
        r.selectNodeContents(value.querySelector("li") || value);
        return {
          width: label.width,
          valueWidth: bounds.width,
          gap: bounds.top - label.bottom,
          lines: new Set([...r.getClientRects()].map((x) => x.y)).size,
          overflow: el.scrollWidth - el.clientWidth,
          bodyOverflow: document.documentElement.scrollWidth - innerWidth,
          pane: document.getElementById("conversation").clientWidth,
        };
      });
      assert(
        g.gap >= -1 && g.valueWidth >= g.width - 1,
        `${width}px screen: answer gets ${g.valueWidth}px of ${g.width}px with a ${g.gap}px gap below question`,
      );
      assert(g.overflow <= 1 && g.bodyOverflow <= 1);
      if (row === single)
        assert(
          g.lines <= 4,
          `First option wraps to ${g.lines} lines at ${width}px`,
        );
      if (width === 1000) assert(g.pane > 560 && g.pane <= 600);
    }
  } finally {
    await ctx.close();
  }
}

if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium,
      browser = await engine.launch();
    try {
      for (const mobile of [false, true]) await verify(browser, mobile);
      for (const width of [320, 390, 1000, 1440])
        await checkLayout(browser, width);
      for (const width of [320, 1440])
        await checkLayout(browser, width, "aurora");
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

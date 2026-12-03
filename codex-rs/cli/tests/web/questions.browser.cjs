const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000323";
const page = (data, nextCursor = null) => ({ data, nextCursor });
const text = (id, value) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text: value }],
});
const answer = (id, value) =>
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
          question: "Where?",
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
    const form = p.locator("#requests form");
    await form.getByLabel("Left", { exact: true }).check();
    await form
      .locator('input[type="password"]')
      .fill("never-show-this-fixture");
    await form.locator('button[type="submit"]').click();
    await messages
      .getByText("Submitted here", { exact: true })
      .first()
      .waitFor();
    assert.ok(selectedResponse);
    send("serverRequest/resolved", { threadId, requestId: 71 });
    await messages.getByText("Resolved", { exact: true }).first().waitFor();
    assert.equal(await messages.getByText("Left", { exact: true }).count(), 0);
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
    await messages
      .locator(".question-answer")
      .getByText("Right", { exact: true })
      .waitFor();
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
    assert.deepEqual(
      await messages
        .getByRole("list", { name: "Suggested answers" })
        .getByRole("listitem")
        .allTextContents(),
      ["Here", "Elsewhere"],
    );
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const mobile of [false, true]) await verify(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

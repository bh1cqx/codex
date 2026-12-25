import assert from "node:assert/strict";
import test from "node:test";
import {
  asyncAnswerText,
  asyncQuestionNarrative,
  catalogQuestionScan,
  earliestDecisionTime,
  pendingDecisionTime,
  finishQuestion,
  isAsyncQuestionOnly,
  observeQuestion,
  observedRows,
  parseQuestionReply,
  questionProjection,
  submitQuestion,
} from "../../src/agents_web/questions.js";

const key = (id, index) =>
  JSON.stringify(["request_user_input_async", id, index]);
const answer = (questionItemId, question, answer) => ({
  questionItemId,
  question,
  answer,
});
const envelope = (answers) =>
  `<send_user_message_question_reply>\n${JSON.stringify(answers)}\n</send_user_message_question_reply>`;
const user = (id, text, rest = []) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text }, ...rest],
});
const agent = (id, questions, text = "") => ({
  type: "agentMessage",
  id,
  delivery: "async",
  questions: questions.map((title) => ({ title, options: ["A", "B"] })),
  text,
});

test("uses native question IDs across turns and shows unmatched batch entries only at the reply", () => {
  const questions = agent("tool", ["Same title", "Same title"]);
  const one = answer(key("tool", 1), "Same title", "B");
  const other = answer(key("other", 0), "Other?", "Notes\n\nacross lines");
  const response = user(
    "reply",
    `# Context from my IDE setup:\nsynthetic file list\n## My request for Codex:\n${envelope([one, other])}`,
    [{ type: "skill", name: "helper", path: "/fixture/SKILL.md" }],
  );
  const early = questionProjection([{ id: "newer", items: [response] }]);
  assert.deepEqual(
    early.fallbacks.get(response).map((r) => r.answers[0]),
    ["B", "Notes\n\nacross lines"],
  );
  const turns = [
    { id: "older", items: [questions] },
    { id: "newer", items: [response] },
  ];
  const joined = questionProjection(turns);
  assert.deepEqual(
    joined.sources.get(questions).map((q) => q.answers),
    [[], ["B"]],
  );
  assert.deepEqual(
    joined.fallbacks.get(response).map((r) => r.prompt),
    ["Other?"],
  );
  assert.deepEqual(
    questionProjection(turns.slice(0, 1))
      .sources.get(questions)
      .map((q) => q.answers),
    [[], []],
  );
  const repeated = questionProjection([
    ...turns,
    { id: "different", items: [user("again", envelope(one))] },
  ]);
  assert.deepEqual(repeated.sources.get(questions)[1].answers, ["B"]);
});

test("only unique unanswered native IDs are actionable, even across paged history", () => {
  const source = agent("reused", ["First?", "Second?"]);
  const duplicate = agent("reused", ["Another?"]);
  const overlong = agent("界".repeat(180), ["Long identifier"]);
  const normal = questionProjection([{ id: "a", items: [source] }]);
  assert.deepEqual(
    normal.sources.get(source).map((x) => x.questionItemId),
    [key("reused", 0), key("reused", 1)],
  );
  const reply = user(
    "reply",
    envelope(answer(key("reused", 1), "Second?", "typed")),
  );
  const merged = questionProjection([
    { id: "older", items: [duplicate, overlong] },
    { id: "a", items: [source, reply] },
  ]);
  assert.equal(merged.sources.get(duplicate)[0].questionItemId, undefined);
  assert.equal(merged.sources.get(source)[0].questionItemId, undefined);
  assert.equal(merged.sources.get(source)[1].questionItemId, undefined);
  assert.equal(merged.sources.get(overlong)[0].questionItemId, undefined);
  assert.deepEqual(merged.sources.get(source)[1].answers, ["typed"]);
});

test("reused question entries pair answers against the current transcript", () => {
  const cache = new WeakMap();
  const source = agent("q", ["Keep it?"]);
  const original = { items: [source] };
  const response = user("r", envelope(answer(key("q", 0), "Keep it?", "Yes")));
  const later = { items: [response] };
  const project = (...turns) => questionProjection(turns, cache);

  const initial = project(original);
  const joined = project({ items: [user("p", "A previous prompt")] }, original, later);
  assert.deepEqual(joined.sources.get(source)[0].answers, ["Yes"]);
  assert.equal(joined.sources.get(source)[0].order, 2);
  assert.deepEqual(initial.sources.get(source)[0].answers, []);
  assert.equal(initial.sources.get(source)[0].questionItemId, key("q", 0));
  assert.deepEqual(project(later, original).fallbacks.get(response)[0].answers, ["Yes"]);
  const duplicate = { items: [agent("q", ["Keep it?"])] };
  assert.deepEqual(project(original, duplicate, later).sources.get(source)[0].answers, []);
  assert.deepEqual(project(original, later).fallbacks.get(response), []);
});

test("formats native tagged single answers with bounded UTF-8 titles and literal exact choices", () => {
  const title = "🌵".repeat(126) + "\r\n界界界";
  const id = key("item", 3),
    answerText = ' $literal </send_user_message_question_reply>\n"yes" ';
  const text = asyncAnswerText(
    { questionItemId: id, prompt: title },
    answerText,
  );
  assert.deepEqual(parseQuestionReply(user("answer", text)), [
    {
      questionItemId: id,
      question: "🌵".repeat(126) + "  界界",
      answer: answerText,
    },
  ]);
  assert.throws(() =>
    asyncAnswerText({ questionItemId: id, prompt: title }, "  "),
  );
  assert.throws(
    () =>
      asyncAnswerText(
        { questionItemId: id, prompt: title },
        "x".repeat(1_048_576),
      ),
    /too long/,
  );
});

test("legacy whole-message IDs match unique targets and leave ambiguity at the user's reply", () => {
  const source = agent("m", ["One?", "Two?"]);
  const exact = user("r", envelope(answer("m", "Two?", "Yes")));
  const missing = user(
    "s",
    envelope(answer("m", "Earlier wording?", "Typed reply")),
  );
  let result = questionProjection([
    { id: "t", items: [source, exact, missing] },
  ]);
  assert.deepEqual(
    result.sources.get(source).map((q) => q.answers),
    [[], ["Yes"]],
  );
  assert.equal(result.fallbacks.get(exact).length, 0);
  assert.equal(result.fallbacks.get(missing)[0].answers[0], "Typed reply");
  // Reused native IDs cannot identify either message on their own.
  const duplicate = agent("m", ["Two?"]);
  result = questionProjection([
    { id: "a", items: [source] },
    { id: "b", items: [duplicate, exact] },
  ]);
  assert.ok(result.sources.get(source).every((q) => !q.answers.length));
  assert.equal(result.fallbacks.get(exact)[0].answers[0], "Yes");
  const early = questionProjection([{ id: "a", items: [exact, source] }]);
  assert.equal(early.fallbacks.get(exact)[0].answers[0], "Yes");
});

test("does not convert arbitrary text, malformed envelopes, embedded examples or messages with extra content", () => {
  const canonical = envelope(answer("m", "Choose?", "Right"));
  for (const item of [
    user("a", "> Choose?\n\nRight"),
    user("b", "I think Right"),
    user("c", `Here is an example: ${canonical}`),
    user("d", canonical + "\nKeep this paragraph."),
    user("e", canonical, [{ type: "image", fileId: "sample" }]),
    user("f", canonical, [{ type: "text", text: "Another note" }]),
    user("g", envelope([])),
    user(
      "h",
      envelope([{ questionItemId: "m", question: "Choose?", answer: 2 }]),
    ),
    { type: "agentMessage", text: canonical },
  ])
    assert.equal(parseQuestionReply(item), null);
  assert.deepEqual(parseQuestionReply(user("s", canonical)), [
    answer("m", "Choose?", "Right"),
  ]);
});

test("only exact repeated native question text is elided, preserving narrative in mixed messages", () => {
  const q = agent("m", ["One?", "Two?"], "One?\n- A\n- B\n\nTwo?\n- A\n- B");
  assert.equal(isAsyncQuestionOnly(q), true);
  assert.equal(
    asyncQuestionNarrative({ ...q, text: "Explanation.\n\n" + q.text }),
    "Explanation.",
  );
  assert.equal(
    asyncQuestionNarrative({ ...q, text: "A different, complete result." }),
    "A different, complete result.",
  );
  assert.equal(isAsyncQuestionOnly({ ...q, text: "Explanation." }), false);
  assert.equal(
    isAsyncQuestionOnly({ ...q, questions: [{ title: null }] }),
    false,
  );
});

test("exact typed question output reveals only known non-secret answers and a generic resolution contains no choice", () => {
  const choices = [
    { id: "choice", question: "Which?" },
    { id: "token", question: "Credential?", isSecret: true },
  ];
  const event = {
    id: 4,
    params: { turnId: "t", itemId: "call", questions: choices },
  };
  const observed = observeQuestion(event, [
    { id: "t", items: [{ id: "prior" }] },
  ]);
  assert.equal(observed.after, "prior");
  assert.deepEqual(finishQuestion(observed).answers, []);
  const body = JSON.stringify({
    answers: {
      choice: { answers: ["A", "Notes"] },
      token: { answers: ["do-not-retain"] },
    },
  });
  const actual = finishQuestion(observed, {
    type: "functionCallOutput",
    id: "call",
    name: "request_user_input",
    output: body,
  });
  assert.deepEqual(actual.answers, [["A", "Notes"], []]);
  assert.ok(!JSON.stringify(actual).includes("do-not-retain"));
  assert.equal(finishQuestion(actual), actual);
  for (const wrong of [
    { id: "different", name: "request_user_input", output: body },
    { id: "call", name: "other", output: body },
    {
      id: "call",
      name: "request_user_input",
      namespace: "foreign",
      output: body,
    },
    { id: "call", name: "request_user_input", output: "not JSON" },
  ])
    assert.deepEqual(
      finishQuestion(observed, { type: "functionCallOutput", ...wrong })
        .answers,
      [],
    );
});

test("only unambiguous non-secret values get a submitted-answer label", () => {
  const questions = [
    { id: "layout", question: "Which layout?" },
    { id: "shared", question: "Which value?" },
    { id: "shared", question: "Private?", isSecret: true },
  ];
  const base = observeQuestion(
    { id: 4, params: { turnId: "t", itemId: "c", questions } },
    [],
  );
  const result = {
    answers: {
      layout: { answers: ["Wide"] },
      shared: { answers: ["keep-private"] },
      unknown: { answers: ["never-requested"] },
    },
  };
  const sending = submitQuestion(base, result);
  result.answers.layout.answers[0] = "Later change";
  const expected = [
    [["Wide"], true],
    [[], false],
    [[], false],
  ];
  const answers = (record) =>
    observedRows(record).map((r) => [r.answers, r.submittedHere]);
  assert.deepEqual(answers(sending), expected);
  assert.deepEqual(answers(finishQuestion(sending)), expected);
  assert.deepEqual(
    answers(
      finishQuestion(sending, {
        type: "functionCallOutput",
        id: "c",
        name: "request_user_input",
        output: { answers: {} },
      }),
    ),
    [
      [[], false],
      [[], false],
      [[], false],
    ],
  );
});

test("pending clocks require an unresolved recorded question or a current approval", () => {
  const start = 1_700_000_000_123;
  const question = { type: "agentMessage", id: "question", questions: [{ title: "Which day?" }], startedAtMs: start };
  for (const value of [undefined, null, "1700000000123", Infinity, 9e15]) {
    const scan = catalogQuestionScan(false);
    scan.observe({ ...question, startedAtMs: value }, "turn");
    assert.equal(scan.sources.get(question.id).startedAtMs, undefined);
  }
  const scan = catalogQuestionScan(false);
  scan.observe(question, "turn");
  assert.equal(scan.sources.get(question.id).startedAtMs, start);
  const row = { id: "owner", hasPendingAsyncQuestion: true, pendingQuestionStartedAtMs: start };
  const state = { connection: "connected", selectedId: row.id, thread: row, activeTurnId: "turn", requests: [] };
  const live = { threadId: row.id, turnId: "turn", startedAtMs: start - 1 };
  const timing = pendingDecisionTime(row, state);
  assert.deepEqual(timing, { at: start, label: "Asked" });
  for (const kind of ["commandExecution", "fileChange", "permissions"]) {
    state.requests = [{ method: `item/${kind}/requestApproval`, params: live }];
    assert.deepEqual(pendingDecisionTime(row, state), { at: start - 1, label: "Requested" });
    for (const fields of [{ threadId: "other" }, { turnId: "past" }, { startedAtMs: null }]) {
      state.requests[0].params = { ...live, ...fields };
      assert.deepEqual(pendingDecisionTime(row, state), timing);
    }
  }
  for (const method of ["item/tool/requestUserInput", "mcpServer/elicitation/request"]) {
    state.requests = [{ method, params: live }];
    assert.equal(pendingDecisionTime({ ...row, hasPendingAsyncQuestion: false }, state), undefined);
  }
  assert.equal(pendingDecisionTime(row, { ...state, connection: "disconnected" }), undefined);
  assert.equal(earliestDecisionTime([{ timing }]), undefined);
  assert.equal(earliestDecisionTime([{ timing }, {}]), start);
  assert.equal(earliestDecisionTime([{}, {}]), undefined);
  assert.equal(earliestDecisionTime([{ timing }, { timing: { ...timing } }]), start);
});

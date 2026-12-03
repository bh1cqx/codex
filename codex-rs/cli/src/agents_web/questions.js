const opening = "<send_user_message_question_reply>";
const closing = "</send_user_message_question_reply>";
const idePrefix = "# Context from my IDE setup:\n";
const ideRequest = "\n## My request for Codex:\n";
const answerTool = "request_user_input";

// Match the native async editor's complete reply envelope, including the older single-reply form.
export function parseQuestionReply(item) {
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return null;
  const content = item.content.filter(
    (part) => !["skill", "mention"].includes(part.type),
  );
  if (
    content.length !== 1 ||
    content[0].type !== "text" ||
    typeof content[0].text !== "string"
  )
    return null;
  let text = content[0].text.trim();
  if (text.startsWith(idePrefix)) {
    const pos = text.lastIndexOf(ideRequest);
    if (pos === -1) return null;
    text = text.slice(pos + ideRequest.length).trim();
  }
  if (!text.startsWith(opening) || !text.endsWith(closing)) return null;
  try {
    const parsed = JSON.parse(text.slice(opening.length, -closing.length));
    const replies = Array.isArray(parsed) ? parsed : [parsed];
    return replies.length &&
      replies.every(
        (r) =>
          typeof r?.questionItemId === "string" &&
          r.questionItemId &&
          typeof r.question === "string" &&
          typeof r.answer === "string",
      )
      ? replies
      : null;
  } catch {
    return null;
  }
}

function nativeQuestions(item) {
  if (
    item.type !== "agentMessage" ||
    !Array.isArray(item.questions) ||
    !item.questions.length
  )
    return null;
  return item.questions.every(
    (q) =>
      typeof q?.title === "string" &&
      q.title.trim() &&
      (q.options == null ||
        (Array.isArray(q.options) &&
          q.options.every((o) => typeof o === "string"))),
  )
    ? item.questions
    : null;
}

function nativeQuestionText(questions) {
  return questions
    .map((q) => [q.title, ...(q.options ?? []).map((s) => `- ${s}`)].join("\n"))
    .join("\n\n");
}

export function asyncQuestionNarrative(item) {
  const questions = nativeQuestions(item);
  const text = item.text ?? "";
  if (!questions) return text;
  const block = nativeQuestionText(questions);
  if (text.trim() === block.trim()) return "";
  const suffix = `\n\n${block}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

export function isAsyncQuestionOnly(item) {
  return Boolean(nativeQuestions(item) && !asyncQuestionNarrative(item).trim());
}

const encoder = new TextEncoder();

// Match the TUI's AnsweredQuestion UTF-8 budget without splitting a character.
export function asyncAnswerText(row, answer) {
  if (!row.questionItemId || typeof answer !== "string" || !answer.trim())
    throw new Error("Enter or choose an answer first.");
  const bytes = new Uint8Array(512);
  const { written } = encoder.encodeInto(row.prompt, bytes);
  const question = new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(bytes.subarray(0, written))
    .replace(/[\n\r]/g, " ");
  const reply = JSON.stringify([
    { answer, question, questionItemId: row.questionItemId },
  ]);
  const text = `${opening}\n${reply}\n${closing}`;
  if (
    text.length > 1_048_576 &&
    (text.length > 2 * 1_048_576 || Array.from(text).length > 1_048_576)
  )
    throw new Error("The answer is too long. Shorten it and try again.");
  return text;
}

function register(map, key, value) {
  // Reused item IDs across turns do not give a unique owner for the answer.
  map.set(key, map.has(key) ? null : value);
}

export function questionProjection(turns) {
  const sources = new Map(),
    replies = new Map(),
    byId = new Map(),
    legacy = new Map();
  let sequence = 0;
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      sequence++;
      const questions = nativeQuestions(item);
      if (questions) {
        const rows = questions.map((q) => ({
          prompt: q.title,
          answers: [],
          options: q.options,
          order: sequence,
        }));
        sources.set(item, rows);
        register(legacy, item.id, rows);
        if (typeof item.id === "string" && item.id)
          for (const [i, row] of rows.entries())
            register(
              byId,
              JSON.stringify(["request_user_input_async", item.id, i]),
              row,
            );
      }
      const parsed = parseQuestionReply(item);
      if (parsed) replies.set(item, { batch: parsed, order: sequence });
    }
  }
  const fallbacks = new Map();
  for (const [item, { batch, order }] of replies) {
    const unpaired = [];
    for (const reply of batch) {
      let row = byId.get(reply.questionItemId);
      if (row === undefined) {
        // Old desktop IDs point at a whole message. Multiple questions need an exact, unique title.
        const rows = legacy.get(reply.questionItemId);
        if (rows?.length === 1) row = rows[0];
        else if (rows) {
          const same = rows.filter((q) => q.prompt === reply.question);
          if (same.length === 1) row = same[0];
        }
      }
      if (row && row.order < order) {
        if (!row.answers.includes(reply.answer)) row.answers.push(reply.answer);
      } else unpaired.push({ prompt: reply.question, answers: [reply.answer] });
    }
    fallbacks.set(item, unpaired);
  }
  for (const [id, row] of byId) {
    if (
      row &&
      !row.answers.length &&
      id.length <= 512 &&
      encoder.encode(id).length <= 512
    )
      row.questionItemId = id;
  }
  return { sources, fallbacks };
}

// The question header records IDs, location and non-secret prompts. Submitted values stay out of this record.
export function observeQuestion(request, turns) {
  const { id: requestId, params } = request;
  if (!params.turnId || !params.itemId || !Array.isArray(params.questions))
    return null;
  const questions = params.questions
    .filter((q) => typeof q.id === "string" && typeof q.question === "string")
    .map((q) => ({
      id: q.id,
      prompt: q.question,
      secret: q.isSecret === true,
    }));
  if (!questions.length) return null;
  return {
    requestId,
    turnId: params.turnId,
    callId: params.itemId,
    after:
      turns.find((turn) => turn.id === params.turnId)?.items?.at(-1)?.id ??
      null,
    questions,
    status: "pending",
  };
}

function safeAnswers(value, questions) {
  let body = value;
  if (Array.isArray(body)) {
    if (body.length !== 1 || body[0]?.type !== "input_text") return null;
    body = body[0].text;
  }
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  const answers = body?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers))
    return null;
  return questions.map((q) => {
    const choice = Object.hasOwn(answers, q.id) ? answers[q.id]?.answers : null;
    return !q.secret &&
      Array.isArray(choice) &&
      choice.every((v) => typeof v === "string")
      ? choice
      : [];
  });
}

export function isQuestionOutput(item) {
  return (
    item?.type === "functionCallOutput" &&
    item.name === answerTool &&
    !item.namespace
  );
}

export function finishQuestion(record, item) {
  if (!record) return null;
  const answers =
    isQuestionOutput(item) && item.id === record.callId
      ? safeAnswers(item.output, record.questions)
      : null;
  if (record.status === "resolved" && !answers) return record;
  return { ...record, status: "resolved", answers: answers || [] };
}

export function observedRows(record) {
  return record.questions.map((q, i) => ({
    prompt: q.prompt,
    answers: record.answers?.[i] ?? [],
    outcome: record.status === "submitted" ? "Submitted here" : "Resolved",
  }));
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function feedbackField(question, index) {
  const field = element("fieldset", "feedback-field");
  const prompt = element("legend", "question-prompt", question.prompt);
  const required = element("span", "question-required", "*");
  required.setAttribute("aria-hidden", "true");
  prompt.append("\u00a0", required);
  field.append(prompt);
  function choice(label, description) {
    const row = element("label", "question-choice");
    const radio = element("input");
    radio.type = "radio";
    radio.name = `question-${index}`;
    radio.value = label;
    radio.required = true;
    const text = element("span", "", label);
    if (description) text.append(element("small", "", description));
    row.append(radio, text);
    field.append(row);
    return radio;
  }
  const choices = question.secret
    ? []
    : (question.choices ?? []).map((o) => choice(o.label, o.description));
  let other, input;
  if (!choices.length || question.allowOther) {
    if (choices.length) other = choice("Other");
    input = element("input", "answer-field");
    input.type = question.secret ? "password" : "text";
    input.autocomplete = "off";
    input.required = !other;
    input.setAttribute(
      "aria-label",
      other ? "Your own answer" : question.prompt,
    );
    input.placeholder = other
      ? "Type a different answer…"
      : "Type your answer…";
    if (other)
      input.addEventListener("input", () => {
        other.checked = true;
      });
    field.append(input);
  }
  return {
    field,
    value() {
      if (!choices.length || other?.checked)
        return input.value.trim() ? input.value : "";
      return choices.find((o) => o.checked)?.value ?? "";
    },
  };
}

export function feedbackCard(
  questions,
  send,
  { index = 1, count = questions.length, availability } = {},
) {
  const form = element("form", "request question-card feedback-request");
  form.setAttribute("aria-label", "Feedback");
  const header = element("div", "question-card-header");
  const caption = element("h3", "question-card-caption");
  const position = element("span", "question-position");
  const collapse = element("button", "question-collapse");
  collapse.type = "button";
  const body = element("div", "question-card-body");
  body.id = `question-${crypto.randomUUID()}`;
  collapse.setAttribute("aria-controls", body.id);
  header.append(
    element("span", "question-card-kind", "Feedback"),
    caption,
    position,
    collapse,
  );
  const fields = questions.map(feedbackField);
  const actions = element("div", "question-card-actions");
  const back = element("button", "secondary", "Back");
  back.type = "button";
  const submit = element("button", "primary");
  submit.type = "submit";
  const error = element("p", "question-card-error");
  error.setAttribute("role", "alert");
  const note = element("p", "question-card-note");
  note.setAttribute("role", "status");
  let current = 0,
    sending = false;
  function sync() {
    const blocked = availability?.() || "";
    const last = current === fields.length - 1;
    for (const [i, item] of fields.entries()) {
      item.field.hidden = i !== current;
      item.field.disabled = i !== current || sending || Boolean(blocked);
    }
    caption.textContent =
      questions[current].header ||
      (body.hidden ? questions[current].prompt : "");
    position.textContent = `${index + current}/${count}`;
    position.setAttribute(
      "aria-label",
      `Question ${index + current} of ${count}`,
    );
    const label = body.hidden ? "Expand question" : "Collapse question";
    collapse.setAttribute("aria-expanded", String(!body.hidden));
    collapse.setAttribute("aria-label", label);
    collapse.title = label;
    back.hidden = current === 0;
    back.disabled = sending;
    submit.textContent = last
      ? questions.length > 1
        ? "Submit answers"
        : "Submit answer"
      : "Next";
    submit.disabled = sending || Boolean(blocked) || !fields[current].value();
    note.textContent = blocked;
  }
  function go(page) {
    current = page;
    error.textContent = "";
    sync();
    const field = fields[current].field;
    (
      field.querySelector("input:checked") || field.querySelector("input")
    )?.focus({ preventScroll: true });
  }
  collapse.onclick = () => {
    body.hidden = !body.hidden;
    sync();
  };
  back.onclick = () => go(current - 1);
  form.oninput = () => {
    error.textContent = "";
    sync();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled || sending || availability?.()) return;
    if (current < fields.length - 1) return go(current + 1);
    const answers = fields.map((item) => item.value());
    if (answers.some((value) => !value)) return;
    sending = true;
    error.textContent = "";
    sync();
    try {
      await send(answers);
    } catch (e) {
      error.textContent = e.message || "Could not submit the answer.";
    } finally {
      sending = false;
      sync();
    }
  };
  actions.append(back, submit);
  body.append(...fields.map((item) => item.field), note, error, actions);
  form.append(header, body);
  sync();
  return form;
}

export function recordedQuestion(row, unavailable) {
  const list = element("dl", "transcript-questions");
  const group = element("div", "transcript-question");
  group.append(element("dt", "question-prompt", row.prompt));
  const values = row.answers?.filter((a) => a.trim()) ?? [];
  if (values.length) {
    for (const value of values)
      group.append(element("dd", "question-answer", value));
  } else if (!row.outcome && !row.answers?.length && row.options?.length) {
    const dd = element("dd", "question-outcome");
    const options = element("ul");
    options.setAttribute("aria-label", "Suggested answers");
    for (const option of row.options) options.append(element("li", "", option));
    dd.append(options);
    group.append(dd);
  } else {
    group.append(
      element(
        "dd",
        "question-outcome",
        row.outcome ??
          (row.answers?.length
            ? "No answer provided"
            : unavailable || "No answer recorded"),
      ),
    );
  }
  if (unavailable && !values.length && !row.outcome && row.options?.length)
    group.append(element("dd", "question-card-note", unavailable));
  list.append(group);
  return list;
}

export function questionDetails(rows) {
  const list = element("div", "question-list");
  list.append(...rows.map((row) => recordedQuestion(row)));
  return list;
}

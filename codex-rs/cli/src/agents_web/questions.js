export const ELICITATION_REQUEST = "mcpServer/elicitation/request";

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

function asyncQuestionId(messageId, index) {
  return JSON.stringify(["request_user_input_async", messageId, index]);
}

function fitsQuestionId(id) {
  return id.length <= 512 && encoder.encode(id).length <= 512;
}

function decisionStart(value) {
  return Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())
    ? value : undefined;
}

function approvalStart(request) {
  return ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(request.method)
    ? decisionStart(request.params.startedAtMs) : undefined;
}

// A status flag alone has no request clock. Live approvals belong to the subscribed session.
export function pendingDecisionTime(row, state) {
  if (!row || state.connection !== "connected" || row.canAcceptDirectInput === false) return;
  let at = row.hasPendingAsyncQuestion ? row.pendingQuestionStartedAtMs : undefined;
  let label = "Asked";
  if (state.thread?.id === row.id && state.selectedId === row.id && state.thread.canAcceptDirectInput !== false && !state.loadingThread && !state.sessionUnavailable) {
    for (const request of state.requests) {
      if (request.params.threadId !== row.id ||
          (state.activeTurnId && request.params.turnId && request.params.turnId !== state.activeTurnId)) continue;
      const start = approvalStart(request);
      if (start !== undefined && (at === undefined || start < at)) {
        at = start;
        label = "Requested";
      }
    }
  }
  if (at !== undefined) return { at, label };
}

export function earliestDecisionTime(candidates) {
  let earliest = Infinity, known = 0;
  for (const { timing } of candidates) {
    if (!timing) continue;
    earliest = Math.min(earliest, timing.at);
    known++;
  }
  return known && candidates.length > 1 ? earliest : undefined;
}

// Read newest first until the prompt that supersedes earlier suggestions.
export function catalogQuestionScan(legacy) {
  const sources = new Map(),
    answered = new Map();
  let complete = false;

  function merge(callId, source) {
    if (sources.has(callId) || !source) {
      // Distinct source messages cannot own the same native call ID.
      sources.set(callId, null);
      return;
    }
    const whole = answered.get(callId);
    // Legacy replay can replace a call ID with an ordinal. A later reply to an
    // unknown call cannot establish which ordinal still needs an answer.
    const uncertain =
      legacy &&
      /^item-\d+$/.test(callId) &&
      answered.size &&
      !whole &&
      !source.questions.some(({ id }) => answered.has(id));
    const questions = source.questions.filter(
      ({ id, legacyTitle }) =>
        !uncertain &&
        !answered.has(id) &&
        !(whole && (source.single || whole.has(legacyTitle))),
    );
    sources.set(callId, { ...source, questions });
  }

  return {
    sources,
    get complete() {
      return complete;
    },
    useCached(previous) {
      for (const [id, source] of previous) merge(id, source);
      complete = true;
    },
    observe(item, turnId) {
      if (complete) return;
      if (item.type === "userMessage") {
        const batch = parseQuestionReply(item);
        if (!batch) {
          complete = true;
          return;
        }
        for (const { questionItemId, question } of batch) {
          if (!answered.has(questionItemId))
            answered.set(questionItemId, new Set());
          answered.get(questionItemId).add(question);
        }
        return;
      }
      const batch = nativeQuestions(item);
      if (!batch || typeof item.id !== "string" || !item.id) return;
      const titleCounts = new Map();
      for (const { title } of batch)
        titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
      const questions = batch.flatMap(({ title }, i) => {
        const id = asyncQuestionId(item.id, i);
        return fitsQuestionId(id)
          ? [
              {
                id,
                title,
                legacyTitle: titleCounts.get(title) === 1 ? title : null,
              },
            ]
          : [];
      });
      merge(item.id, {
        turnId,
        startedAtMs: decisionStart(item.startedAtMs),
        single: batch.length === 1,
        questions,
      });
    },
  };
}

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

function questionEntries(items, entriesByItems) {
  const cached = entriesByItems?.get(items);
  if (cached) return cached;
  const entries = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const questions = nativeQuestions(item);
    const batch = parseQuestionReply(item);
    if (questions || batch) entries.push({ item, index, questions, batch });
  }
  entriesByItems?.set(items, entries);
  return entries;
}

export function questionProjection(turns, entriesByItems) {
  const sources = new Map(),
    replies = new Map(),
    byId = new Map(),
    legacy = new Map();
  let sequence = 0;
  for (const turn of turns) {
    const items = turn.items;
    if (!items?.length) continue;
    for (const { item, index, questions, batch } of questionEntries(items, entriesByItems)) {
      const order = sequence + index + 1;
      if (questions) {
        const rows = questions.map((q) => ({
          prompt: q.title,
          answers: [],
          options: q.options,
          order,
        }));
        sources.set(item, rows);
        register(legacy, item.id, rows);
        if (typeof item.id === "string" && item.id)
          for (const [i, row] of rows.entries())
            register(byId, asyncQuestionId(item.id, i), row);
      }
      if (batch) replies.set(item, { batch, order });
    }
    sequence += items.length;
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
    if (row && !row.answers.length && fitsQuestionId(id))
      row.questionItemId = id;
  }
  return { sources, fallbacks };
}

export function validRequestQuestions(questions) {
  return (
    Array.isArray(questions) &&
    questions.every(
      (q) =>
        typeof q?.id === "string" &&
        q.id.trim() &&
        typeof q.question === "string" &&
        (q.options == null ||
          (Array.isArray(q.options) &&
            q.options.every((option) => typeof option?.label === "string"))),
    )
  );
}

// A live request supplies the question IDs and secret flags its later output omits.
export function observeQuestion(request, turns) {
  const { id: requestId, params } = request;
  if (
    !params?.turnId ||
    !params.itemId ||
    !validRequestQuestions(params.questions)
  )
    return null;
  const questions = params.questions.map((q) => ({
    id: q.id,
    prompt: q.question,
    secret: q.isSecret !== undefined && q.isSecret !== false,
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
  const counts = new Map();
  for (const { id } of questions) counts.set(id, (counts.get(id) ?? 0) + 1);
  return questions.map((q) => {
    const choice = Object.hasOwn(answers, q.id) ? answers[q.id]?.answers : null;
    return !q.secret &&
      counts.get(q.id) === 1 &&
      Array.isArray(choice) &&
      choice.every((v) => typeof v === "string")
      ? [...choice]
      : [];
  });
}

export function submitQuestion(record, result) {
  return {
    ...record,
    status: "submitted",
    submittedHere: true,
    answers: safeAnswers(result, record.questions) ?? [],
  };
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
  return {
    ...record,
    status: "resolved",
    submittedHere: !answers && record.submittedHere === true,
    answers: answers ?? record.answers ?? [],
  };
}

export function observedRows(record) {
  return record.questions.map((q, i) => ({
    prompt: q.prompt,
    answers: record.answers?.[i] ?? [],
    submittedHere:
      record.submittedHere === true && Boolean(record.answers?.[i]?.length),
    outcome: record.status === "submitted" ? "Submitted here" : "Resolved",
  }));
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function supportedElicitation(p) {
  if (
    !p ||
    typeof p.serverName !== "string" ||
    !p.serverName.trim() ||
    typeof p.message !== "string" ||
    (p.serverName === "codex_apps" && p.environmentId == null)
  )
    return false;
  if (p.mode === "url")
    return (
      typeof p.url === "string" &&
      typeof p.elicitationId === "string" &&
      Boolean(p.elicitationId.trim())
    );
  const schema = p.requestedSchema;
  return (
    p.mode === "form" &&
    !Object.hasOwn(p._meta ?? {}, "codex_approval_kind") &&
    schema?.type === "object" &&
    schema.properties &&
    typeof schema.properties === "object" &&
    !Array.isArray(schema.properties) &&
    Object.keys(schema.properties).length > 0 &&
    Array.isArray(schema.required ?? []) &&
    (schema.required ?? []).every((key) =>
      Object.hasOwn(schema.properties, key),
    )
  );
}

function numberFieldError(raw, field) {
  if (!raw) return "";
  const integer = field.type === "integer";
  const syntax = integer
    ? /^[+-]?\d+$/
    : /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  if (!syntax.test(raw) || !Number.isFinite(Number(raw)))
    return integer ? "Enter a whole number." : "Enter a finite number.";
  const whole = /^[+-]?\d+$/.test(raw) ? BigInt(raw) : null;
  if (integer && (whole < -(1n << 63n) || whole >= 1n << 64n))
    return "Enter a whole number within the 64-bit range.";
  const value = whole ?? Number(raw);
  // The gateway sends JSON integers outside the safe Number range as decimal text.
  const bound = (limit) => typeof limit === "string" ? BigInt(limit) : limit;
  if (field.minimum != null && value < bound(field.minimum))
    return `Enter a value of at least ${field.minimum}.`;
  if (field.maximum != null && value > bound(field.maximum))
    return `Enter a value of at most ${field.maximum}.`;
  return "";
}

function formField(key, field, required) {
  const row = element("div", "mcp-form-field");
  const label = element("label", "question-prompt", field.title || key);
  row.dataset.questionPrompt = field.title || key;
  const multiple = field.type === "array";
  const choices = multiple ? field.items : field;
  const options =
    field.type === "boolean"
      ? [
          { value: true, title: "Yes" },
          { value: false, title: "No" },
        ]
      : (choices.enum?.map((value, i) => ({
          value,
          title: choices.enumNames?.[i] ?? value,
        })) ??
        (choices.oneOf ?? choices.anyOf)?.map((o) => ({
          value: o.const,
          title: o.title,
        })));
  const input = element(options ? "select" : "input", "answer-field");
  input.id = `mcp-field-${crypto.randomUUID()}`;
  label.htmlFor = input.id;
  if (required) {
    const mark = element("span", "question-required", " *");
    mark.setAttribute("aria-hidden", "true");
    label.append(mark);
    input.setAttribute("aria-required", "true");
  }
  input.required = required && !multiple;
  if (options) {
    input.multiple = multiple;
    if (!multiple) input.add(new Option("Choose…", ""));
    for (const [i, { value, title }] of options.entries()) {
      const selected = multiple
        ? field.default?.includes(value)
        : field.default === value;
      input.add(new Option(title, String(i), false, Boolean(selected)));
    }
  } else {
    input.type =
      { email: "email", date: "date", uri: "url" }[field.format] ?? "text";
    if (field.format === "date") input.max = "9999-12-31";
    if (field.type === "integer" || field.type === "number")
      input.inputMode = field.type === "integer" ? "numeric" : "decimal";
    if (field.format === "date-time")
      input.placeholder = "2026-01-31T14:30:00Z";
    if (field.default != null)
      input.value =
        (field.type === "integer" || field.type === "number") && Number.isInteger(field.default)
          ? BigInt(field.default).toString()
          : String(field.default);
  }
  row.append(element("span", "question-role", "Question"), label);
  if (field.description) {
    const hint = element("small", "question-card-note", field.description);
    hint.id = input.id + "-hint";
    input.setAttribute("aria-describedby", hint.id);
    row.append(hint);
  }
  row.append(
    element("span", "question-role answer-role", "Your answer"),
    input,
  );
  function read() {
    if (multiple) {
      const selected = [...input.selectedOptions].map(
        (o) => options[Number(o.value)].value,
      );
      const present = selected.length > 0 || required;
      const tooFew =
        present && field.minItems != null && selected.length < field.minItems;
      const tooMany =
        field.maxItems != null && selected.length > field.maxItems;
      input.setCustomValidity(
        tooFew
          ? `Choose at least ${field.minItems}.`
          : tooMany
            ? `Choose at most ${field.maxItems}.`
            : "",
      );
      return present ? selected : undefined;
    }
    const raw = input.value;
    if (options) return raw === "" ? undefined : options[Number(raw)].value;
    let error = "";
    if (field.type !== "string") error = numberFieldError(raw, field);
    else if (raw) {
      const length =
        field.minLength != null || field.maxLength != null
          ? Array.from(raw).length
          : 0;
      if (field.minLength != null && length < field.minLength)
        error = `Enter at least ${field.minLength} characters.`;
      else if (field.maxLength != null && length > field.maxLength)
        error = `Enter at most ${field.maxLength} characters.`;
      else if (
        field.format === "date-time" &&
        (!/^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)$/.test(
          raw,
        ) ||
          !Number.isFinite(Date.parse(raw)) ||
          new Date(raw.slice(0, 10) + "T00:00:00Z").getUTCDate() !==
            Number(raw.slice(8, 10)) ||
          Number(raw.slice(11, 13)) > 23)
      )
        error = "Include a valid date, time, and time zone.";
    }
    input.setCustomValidity(error);
    return raw === "" ? undefined : raw;
  }
  input.oninput = () => input.setCustomValidity("");
  return { key, row, input, read, privateValue: field.writeOnly === true || field.format === "password" };
}

export function elicitationForm(p, send, draft) {
  const form = element("form", "request question-card mcp-form");
  const title = `Questions from ${p.serverName}`;
  form.setAttribute("aria-label", title);
  form.autocomplete = "off";
  form.noValidate = true;
  form.append(
    element("h3", "question-card-caption", title),
    element("p", "plain", p.message),
  );
  if (p.environmentId)
    form.append(
      element("p", "question-card-note", `Environment: ${p.environmentId}`),
    );
  const required = new Set(p.requestedSchema.required);
  const fields = Object.entries(p.requestedSchema.properties).map(
    ([key, field]) => formField(key, field, required.has(key)),
  );
  const values = () => fields.map(({ input }) =>
    input.multiple
      ? [...input.selectedOptions].map(option => option.value)
      : input.value,
  );
  const actions = element("div", "actions question-card-actions");
  const error = element("p", "question-card-error");
  error.setAttribute("role", "alert");
  let sending = false;
  async function reply(action, content) {
    if (sending) return;
    sending = true;
    for (const b of actions.children) b.disabled = true;
    try {
      const delivered = await send({ action, content, _meta: null });
      if (delivered === false) return;
      form.removeAttribute("data-unsent-response");
      if (draft) delete draft.values;
    } catch (e) {
      error.textContent = e.message || "Could not send the response.";
    } finally {
      sending = false;
      for (const b of actions.children) b.disabled = false;
    }
  }
  for (const [text, action] of [
    ["Submit", "accept"],
    ["Decline", "decline"],
    ["Cancel", "cancel"],
  ]) {
    const button = element(
      "button",
      action === "accept" ? "primary" : "secondary",
      text,
    );
    button.type = action === "accept" ? "submit" : "button";
    if (action !== "accept") button.onclick = () => reply(action, null);
    actions.append(button);
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    const entries = fields
      .map((f) => [f.key, f.read()])
      .filter(([, value]) => value !== undefined);
    if (form.reportValidity())
      void reply("accept", Object.fromEntries(entries));
  };
  const body = element("div", "mcp-form-fields");
  for (const field of fields) body.append(field.row);
  form.append(body, error, actions);
  const original = JSON.stringify(values());
  if (draft?.values) {
    for (const [i, { input }] of fields.entries()) {
      const saved = draft.values[i];
      if (saved === undefined) continue;
      if (input.multiple) {
        for (const option of input.options) option.selected = saved.includes(option.value);
      } else input.value = saved;
    }
  }
  function trackEdits() {
    const current = values();
    const changed = JSON.stringify(current) !== original;
    form.toggleAttribute("data-unsent-response", changed);
    if (!draft) return;
    if (changed) draft.values = current.map((value, i) => fields[i].privateValue ? undefined : value);
    else delete draft.values;
  }
  form.oninput = form.onchange = trackEdits;
  if (draft?.values) trackEdits();
  return form;
}

function feedbackField(question, index, saved) {
  const field = element("fieldset", "feedback-field");
  field.dataset.questionPrompt = question.prompt;
  const prompt = element("legend", "question-prompt", question.prompt);
  const required = element("span", "question-required", "*");
  required.setAttribute("aria-hidden", "true");
  prompt.append("\u00a0", required);
  field.append(
    prompt,
    element("span", "question-role answer-role", "Your answer"),
  );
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
    if (choices.length) {
      other = choice("Other");
      other.dataset.otherAnswer = "";
    }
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
  const radios = other ? [...choices, other] : choices;
  if (saved && !question.secret) {
    if (input) input.value = saved.text;
    if (radios[saved.choice]) radios[saved.choice].checked = true;
  }
  return {
    field,
    snapshot() {
      if (!question.secret)
        return {
          text: input?.value ?? "",
          choice: radios.findIndex((r) => r.checked),
        };
    },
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
  { index = 1, count = questions.length, availability, draft } = {},
) {
  const form = element("form", "request question-card feedback-request");
  form.setAttribute("aria-label", "Question");
  const header = element("div", "question-card-header");
  const caption = element("h3", "question-card-caption");
  const position = element("span", "question-position");
  const collapse = element("button", "question-collapse");
  collapse.type = "button";
  const body = element("div", "question-card-body");
  body.id = `question-${crypto.randomUUID()}`;
  collapse.setAttribute("aria-controls", body.id);
  header.append(
    element("span", "question-card-kind question-role", "Question"),
    caption,
    position,
    collapse,
  );
  const fields = questions.map((q, i) =>
    feedbackField(q, i, draft?.fields?.[i]),
  );
  const actions = element("div", "question-card-actions");
  const back = element("button", "secondary", "Back");
  back.type = "button";
  const submit = element("button", "primary");
  submit.type = "submit";
  const error = element("p", "question-card-error");
  error.setAttribute("role", "alert");
  const note = element("p", "question-card-note");
  note.setAttribute("role", "status");
  let current = draft?.page ?? 0,
    sending = false;
  // Secret answers must be entered again when a form is reopened.
  const missing = fields.findIndex((field, i) => i < current && !field.value());
  if (missing >= 0) current = missing;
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
    if (draft) draft.page = current;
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
  function noteDraft() {
    form.toggleAttribute(
      "data-unsent-response",
      fields.some((field) => Boolean(field.value())),
    );
  }
  noteDraft();
  form.oninput = () => {
    noteDraft();
    if (draft) draft.fields = fields.map((item) => item.snapshot());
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
      form.removeAttribute("data-unsent-response");
      if (draft) {
        delete draft.fields;
        delete draft.page;
      }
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

export function recordedQuestion(row, renderInline, unavailable) {
  const group = element("dl", "transcript-questions transcript-question");
  const prompt = element("dd", "question-prompt rich");
  prompt.dir = "auto";
  renderInline(prompt, row.prompt);
  group.append(element("dt", "question-role", "Question"), prompt);
  const values = row.answers?.filter((a) => a.trim()) ?? [];
  if (values.length) {
    const noun = values.length === 1 ? "Answer" : "Answers";
    const label = row.submittedHere ? `Submitted ${noun.toLowerCase()}` : noun;
    group.append(element("dt", "question-role answer-role", label));
    for (const value of values) {
      const answer = element("dd", "question-answer", value);
      answer.dir = "auto";
      group.append(answer);
    }
  } else if (!row.outcome && !row.answers?.length && row.options?.length) {
    const dd = element("dd", "question-outcome");
    const options = element("ul");
    options.setAttribute("aria-label", "Suggested answers");
    for (const option of row.options) options.append(element("li", "", option));
    dd.append(options);
    group.append(element("dt", "question-role", "Suggested answers"), dd);
    if (unavailable)
      group.append(
        element("dt", "question-role", "Status"),
        element("dd", "question-outcome", unavailable),
      );
  } else {
    group.append(
      element("dt", "question-role", "Status"),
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
  return group;
}

export function questionDetails(rows, renderInline) {
  const list = element("div", "question-list");
  list.append(...rows.map((row) => recordedQuestion(row, renderInline)));
  return list;
}

export function watchDirectoryFit(plain, details) {
  const summary = details.querySelector("summary");
  function fit() {
    if (!plain.clientWidth) return;
    const fits = plain.scrollWidth <= plain.clientWidth && !/[\r\n]/.test(plain.textContent);
    if (details.hidden === fits) return;
    const focused = fits ? details.contains(document.activeElement) : document.activeElement === plain;
    if (fits) details.open = false;
    details.hidden = fits;
    if (focused) (fits ? plain : summary).focus({ preventScroll: true });
  }
  new ResizeObserver(() => requestAnimationFrame(fit)).observe(plain);
  return fit;
}

// The inbox attaches only the session the reader chooses. Decisions stay bound to their original owner.
export function installDecisionInbox({
  getState,
  isCompositionKey,
  catalogStatus,
  threadTitle,
  directoryLabel,
  sessionQuestion,
  sessionSearchPattern,
  renderQuestionMatch,
  decisionTimeLabel,
  approvalTitle,
  renderRequest,
  renderAsyncQuestions,
  openOwner,
  restoreOwner,
  loadEarlier,
  onClose,
  onPaneChange,
}) {
  const $ = (name) =>
    document.getElementById(
      name === "dialog" ? "decision-inbox" : "inbox-" + name,
    );
  const panel = $("dialog"),
    list = $("list"),
    body = $("decisions"),
    picker = $("choice"),
    filter = $("query");
  const location = $("location"), pathDetails = $("location-details");
  const fitDirectory = watchDirectoryFit(location, pathDetails);
  let committedFilter, enterChoice;
  let directoryOwner;
  let selected,
    original,
    opener,
    generation = 0,
    loading = false,
    failure = "";
  let listVersion,
    cardVersion,
    cardEpoch = 0,
    chosen,
    chosenRequest,
    rows = [],
    choices = [],
    visited = new Set();
  let projectionInputs, projected, fetchCheckpoint, cardEvidence;
  const edits = new Map();
  const formKey = (threadId, requestId) => JSON.stringify(["form", threadId, requestId]);
  let inScope, direct;
  let draftOwner, pickerItems, pressed, releaseTimer;
  const titleFor = (row) => threadTitle(row);
  const isDecision = (kind) => kind === "input" || kind === "approval";
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  function setDirectory(owner, path = "") {
    const changed = owner !== directoryOwner || location.textContent !== path;
    if (changed) {
      const focused = pathDetails.contains(document.activeElement) || document.activeElement === location;
      directoryOwner = owner;
      pathDetails.open = false;
      setText(location, path);
      setText($("location-full"), path);
      $("directory").hidden = !path;
      if (path) fitDirectory();
      if (focused && panel.open) {
        const target = !path ? $("owner") : pathDetails.hidden ? location : pathDetails.querySelector("summary");
        target.focus({ preventScroll: true });
      }
    }
    setText($("location-label"), path ? directoryLabel(path) : "");
  }
  $("select-location").onclick = () => {
    const state = getState();
    if (panel.open && pathDetails.open && directoryOwner === selected?.id && draftOwner === state.catalogAccount &&
        state.selectedId === directoryOwner && state.mainId === directoryOwner)
      window.getSelection()?.selectAllChildren($("location-full"));
  };
  function selectDecision(choice) {
    if (!choice) return;
    chosen = choice.key;
    selected.expectedTurn = choice.turnId;
    chosenRequest = choice.request;
    sync();
  }
  function selectRow(row, question) {
    if (!row || !panel.open) return;
    const s = getState();
    if (
      selected?.id === row.id &&
      s.mainId === row.id &&
      s.selectedId === row.id &&
      s.thread?.id === row.id &&
      !s.loadingThread &&
      !failure
    ) {
      panel.dataset.pane = "detail";
      sync();
      onPaneChange?.();
      $("owner").focus({ preventScroll: true });
      return;
    }
    selected = {
      id: row.id,
      title: titleFor(row),
      cwd: row.cwd ?? "",
      kind: catalogStatus(row)[0],
    };
    const id = selected.id;
    const mine = ++generation;
    chosen = question ? JSON.stringify(["async", question.id]) : null;
    selected.expectedTurn = question?.turn;
    chosenRequest = cardVersion = null;
    body.replaceChildren();
    cardEpoch++;
    loading = false;
    failure = "";
    choices = [];
    visited.clear();
    fetchCheckpoint = null;
    panel.dataset.pane = "detail";
    onPaneChange?.();
    if (
      s.selectedId !== id ||
      s.mainId !== id ||
      (!s.thread && !s.loadingThread)
    ) {
      openOwner(id).catch((error) => {
        if (panel.open && generation === mine) {
          failure = error.message;
          sync();
        }
      });
    }
    sync();
    $("owner").focus({ preventScroll: true });
  }
  function projection(s) {
    const inputs = [
      s.thread.id,
      s.thread.historyMode,
      s.turns,
      s.requests,
      s.submittedQuestions,
      s.unconfirmedQuestions,
      s.activeTurnId,
      s.hasOlderTurns,
    ];
    if (projectionInputs && inputs.every((v, i) => v === projectionInputs[i]))
      return projected;
    projectionInputs = inputs;
    const items = [];
    for (const request of s.requests) {
      const external = request.method === ELICITATION_REQUEST;
      if (
        request.params.threadId !== s.thread.id ||
        (!external &&
          request.params.turnId &&
          s.activeTurnId &&
          request.params.turnId !== s.activeTurnId)
      )
        continue;
      const question = request.method === "item/tool/requestUserInput";
      if (question && !request.params.questions?.length) continue;
      items.push({
        key: JSON.stringify(["request", request.id]),
        request,
        startedAtMs: approvalStart(request),
        title: question
          ? request.params.questions[0].question ||
            request.params.questions[0].header ||
            "Question"
          : external
            ? request.params.mode === "form"
              ? `Questions from ${request.params.serverName}`
              : `External action · ${request.params.serverName}`
            : approvalTitle(request),
        kind: question || external ? "input" : "approval",
        turnId: request.params.turnId,
      });
    }
    const scan = catalogQuestionScan(s.thread.historyMode === "legacy");
    for (let i = s.turns.length - 1; i >= 0 && !scan.complete; i--) {
      const turn = s.turns[i];
      for (let j = turn.items.length - 1; j >= 0 && !scan.complete; j--)
        scan.observe(turn.items[j], turn.id);
    }
    const complete = scan.complete || !s.hasOlderTurns;
    if (![...scan.sources.values()].some(source => source?.questions.length))
      return (projected = { items, complete });
    const { sources } = questionProjection(s.turns);
    for (const turn of [...s.turns].reverse()) {
      if (s.activeTurnId && turn.id !== s.activeTurnId) continue;
      for (const item of turn.items) {
        const pending = scan.sources.get(item.id);
        if (!pending || pending.turnId !== turn.id) continue;
        for (const row of sources.get(item) ?? []) {
          const key = row.questionItemId;
          if (
            !key ||
            !pending.questions.some((q) => q.id === key) ||
            s.submittedQuestions.has(key) ||
            s.unconfirmedQuestions.has(key)
          )
            continue;
          items.push({
            key: JSON.stringify(["async", key]),
            title: row.prompt,
            kind: "input",
            startedAtMs: pending.startedAtMs,
            turnId: turn.id,
            row,
          });
        }
      }
    }
    return (projected = { items, complete });
  }
  function updatePicker(items, current) {
    const visible = items.length > 1 || (items.length === 1 && !current);
    $("picker").hidden = !visible;
    if (!visible) return;
    if (items !== pickerItems) {
      pickerItems = items;
      const labels = items.map((choice, i) => {
        const params = choice.request?.params;
        const detail =
          choice.kind === "approval"
            ? params.command ||
              params.networkApprovalContext?.host ||
              params.grantRoot ||
              params.reason
            : choice.request?.method === ELICITATION_REQUEST &&
              params.environmentId;
        const title =
          typeof detail === "string" && detail.trim()
            ? `${choice.title} · ${detail}`
            : choice.title;
        return `${i + 1}. ${title.replace(/\s+/g, " ").trim()}`;
      });
      if (
        picker.length !== items.length + 1 ||
        items.some((choice, i) => {
          const option = picker.options[i + 1];
          return option.value !== choice.key || option.text !== labels[i];
        })
      ) {
        const placeholder = new Option("Choose a pending decision", "");
        placeholder.disabled = true;
        placeholder.hidden = true;
        picker.replaceChildren(
          placeholder,
          ...items.map((c, i) => new Option(labels[i], c.key)),
        );
      }
    }
    const key = current?.key ?? "";
    if (picker.value !== key) picker.value = key;
  }
  function updateList(s) {
    const query = (committedFilter ?? filter.value).trim();
    const match = sessionSearchPattern(query);
    const candidates = [];
    for (const row of s.threads) {
      if (inScope && !inScope(row)) continue;
      const [kind, label] = catalogStatus(row);
      if (!isDecision(kind) && kind !== "error") continue;
      const title = titleFor(row);
      const question = match && sessionQuestion(row, match, s);
      if (
        match &&
        !question &&
        ![title, row.cwd, label].some((text) => text && match.test(text))
      )
        continue;
      const timing = isDecision(kind) && pendingDecisionTime(row, s);
      const directory = row.cwd ? directoryLabel(row.cwd) : "";
      candidates.push({ row, kind, label, title, question, timing, directory });
    }
    rows = candidates;
    const decisions = candidates.filter(({ kind }) => isDecision(kind));
    const errors = candidates.filter(({ kind }) => kind === "error");
    const earliest = earliestDecisionTime(decisions);
    const version = JSON.stringify([
      selected?.id,
      query,
      candidates.map(({ row, kind, title, question, timing, directory }) => [
        row.id,
        kind,
        title,
        row.cwd,
        directory,
        question,
        timing?.at,
        timing && decisionTimeLabel(timing, earliest),
      ]),
    ]);
    setText(
      $("count"),
      `${decisions.length} ${decisions.length === 1 ? "session awaiting a decision" : "sessions awaiting decisions"}${query ? " shown" : ""}`,
    );
    if (pressed || version === listVersion) return;
    listVersion = version;
    const focused = document.activeElement;
    const focusId = list.contains(focused) && focused.dataset.inboxThread;
    const buttons = focusId ? new Map() : null;
    const fragment = document.createDocumentFragment();
    for (const [name, group] of [
      ["Decisions", decisions],
      ["Errors", errors],
    ]) {
      const heading = element("h3", "inbox-group", name);
      heading.append(
        element("span", "inbox-group-count", String(group.length)),
      );
      fragment.append(heading);
      if (!group.length) {
        fragment.append(
          element(
            "p",
            "inbox-empty",
            query
              ? `No matching ${name.toLowerCase()} in the sessions shown.`
              : name === "Errors"
                ? "No errors."
                : "No decisions found in the sessions shown.",
          ),
        );
        continue;
      }
      for (const { row, kind, label, title, question, timing, directory } of group) {
        const button = element("button", "inbox-entry");
        button.type = "button";
        button.dataset.inboxThread = row.id;
        buttons?.set(row.id, button);
        button.dataset.status = kind;
        if (selected?.id === row.id)
          button.setAttribute("aria-current", "true");
        button.append(
          element("strong", "inbox-session", title),
          element("span", "inbox-kind", label),
        );
        if (row.cwd) {
          const cwd = element("bdi", "inbox-cwd", directory);
          cwd.title = row.cwd;
          if (directory !== row.cwd) {
            const hiddenMatch = match && !match.test(directory) && match.exec(row.cwd);
            if (hiddenMatch) {
              const excerpt = element("bdi");
              excerpt.append(element("mark", "", hiddenMatch[0]));
              cwd.prepend(excerpt, " · ");
            }
            cwd.setAttribute("aria-hidden", "true");
            button.append(element("bdi", "sr-only", row.cwd));
          }
          button.append(cwd);
        }
        if (question) {
          const excerpt = element("bdi", "inbox-question");
          renderQuestionMatch(excerpt, question, match);
          button.append(excerpt);
        }
        if (timing) {
          const time = element("time", "inbox-cwd", decisionTimeLabel(timing, earliest));
          const date = new Date(timing.at);
          time.dateTime = date.toISOString();
          time.title = `${timing.label} ${date.toLocaleString()}`;
          button.append(time);
        }
        fragment.append(button);
      }
    }
    function neighbor(direction) {
      for (let row = focused[direction]; row; row = row[direction]) {
        const button = buttons.get(row.dataset.inboxThread);
        if (button) return button;
      }
    }
    const target =
      buttons &&
      (buttons.get(focusId) ||
        neighbor("nextElementSibling") ||
        neighbor("previousElementSibling") ||
        fragment.querySelector("button") ||
        $("close"));
    const oldBounds = target && focused.getBoundingClientRect();
    const paneBounds = target && list.getBoundingClientRect();
    list.replaceChildren(fragment);
    if (target) {
      target.focus({ preventScroll: true });
      if (
        list.contains(target) &&
        oldBounds.bottom > paneBounds.top &&
        oldBounds.top < paneBounds.bottom
      ) {
        const bounds = target.getBoundingClientRect();
        if (bounds.bottom <= paneBounds.top || bounds.top >= paneBounds.bottom)
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }
  function checkEarlier() {
    if (loading || !selected) return;
    const mine = generation;
    fetchCheckpoint = selected.id;
    loading = true;
    failure = "";
    sync();
    Promise.resolve()
      .then(() => {
        if (
          panel.open &&
          generation === mine &&
          getState().thread?.id === selected.id
        )
          return loadEarlier();
      })
      .catch((error) => {
        if (mine === generation) failure = error.message;
      })
      .finally(() => {
        if (mine === generation) {
          loading = false;
          sync();
        }
      });
  }
  function nextChoice() {
    const others = choices.filter((c) => !visited.has(c.request || c.key));
    if (others.length) return { choice: others[0] };
    const index = rows.findIndex(({ row }) => row.id === selected?.id);
    for (let n = 1; n <= rows.length; n++) {
      const candidate = rows[(index + n) % rows.length];
      if (isDecision(candidate.kind) && candidate.row.id !== selected?.id)
        return candidate;
    }
    const pending = choices.find(
      (c) => c.key !== chosen || c.request !== chosenRequest,
    );
    if (pending) return { choice: pending };
  }
  function sync() {
    if (!panel.open) return;
    const s = getState();
    if (!s) return;
    if (s.connection !== "connected" || draftOwner !== s.catalogAccount)
      edits.clear();
    if (draftOwner !== s.catalogAccount) cardVersion = undefined;
    draftOwner = s.catalogAccount;
    if (direct && (direct.account !== s.catalogAccount || s.connection !== "connected")) return close(false);
    if (!direct) updateList(s);
    $("back").hidden = Boolean(direct) || !selected || panel.dataset.pane !== "detail";
    $("earlier").hidden = true;
    $("next").hidden = true;
    const id = selected?.id;
    if (!id) {
      setDirectory(null);
      $("picker").hidden = true;
      setText($("owner"), "Select a session");
      setText($("status"), "Choose a session to review its current request.");
      return;
    }
    const owner = s.threads.find((t) => t.id === id);
    setText($("owner"), owner ? titleFor(owner) : selected.title);
    setDirectory(id, owner?.cwd ?? selected.cwd);
    const attached =
      s.connection === "connected" &&
      !s.loadingThread &&
      s.thread?.id === id &&
      s.selectedId === id &&
      s.mainId === id;
    const available =
      attached &&
      s.thread.canAcceptDirectInput !== false &&
      !s.sessionUnavailable;
    const data = available ? projection(s) : { items: [], complete: true };
    choices = data.items;
    if (!chosen && choices.length && (!direct || choices.length === 1)) {
      chosen = choices[0].key;
      chosenRequest = choices[0].request;
    }
    const current = available
      ? choices.find(
          (c) =>
            c.key === chosen && (!selected.expectedTurn || c.turnId === selected.expectedTurn) &&
            (!c.request || c.request === chosenRequest),
        )
      : null;
    updatePicker(choices, current);
    let status = "";
    if (s.connection !== "connected")
      status = "Reconnect to review this session.";
    else if (s.selectedId !== id || s.mainId !== id)
      status = "The selected session changed.";
    else if (s.loadingThread) status = "Opening session…";
    else if (!attached)
      status =
        s.threadLoadError ||
        s.sessionUnavailable ||
        failure ||
        "This session is unavailable.";
    else if (!available) status = "This session is read-only.";
    else if (!current && chosen) status = "This decision is no longer pending.";
    else if (!current && choices.length) status = "Choose a pending decision.";
    else if (!current && owner && catalogStatus(owner)[0] === "error")
      status =
        s.turns.findLast((turn) => turn.error)?.error?.message ||
        "This session reported an error.";
    else if (!current && owner && isDecision(catalogStatus(owner)[0]))
      status = "Waiting for a confirmed request from this session.";
    else if (!current) status = "No pending decision in this session.";
    if (current?.startedAtMs !== undefined)
      status = decisionTimeLabel({ at: current.startedAtMs, label: current.kind === "approval" ? "Requested" : "Asked" });
    if (failure && attached) status = failure;
    setText($("status"), status);
    if (current) visited.add(current.request || current.key);
    const version =
      current?.request ??
      (current &&
        JSON.stringify([current.turnId, current.key, current.title, current.row.options]));
    const evidence =
      current?.request?.method === "item/fileChange/requestApproval"
        ? s.turns
            .find((turn) => turn.id === current.turnId)
            ?.items.find((item) => item.id === current.request.params.itemId)
        : null;
    if (cardVersion !== version || cardEvidence !== evidence) {
      cardEvidence = evidence;
      cardVersion = version;
      const epoch = ++cardEpoch;
      body.replaceChildren();
      if (current) {
        const allowed = () => {
          const latest = getState();
          if (
            !panel.open ||
            epoch !== cardEpoch ||
            latest.catalogAccount !== draftOwner ||
            latest.selectedId !== id ||
            latest.mainId !== id ||
            latest.thread?.id !== id ||
            latest.thread.canAcceptDirectInput === false ||
            latest.loadingThread ||
            latest.connection !== "connected"
          )
            return false;
          return projection(latest).items.some(
            (c) =>
              c.key === current.key && c.turnId === current.turnId &&
              (!c.request || c.request === current.request),
          );
        };
        let draft;
        if (current.request?.method === ELICITATION_REQUEST && current.request.params.mode === "form") {
          // Resuming the thread replays the pending request as a new object.
          const key = formKey(id, current.request.id);
          const params = JSON.stringify(current.request.params);
          draft = edits.get(key);
          if (draft?.params !== params) {
            draft = { params };
            edits.set(key, draft);
          }
        } else if (current.kind === "input" && current.request?.method !== ELICITATION_REQUEST) {
          const key = JSON.stringify([
            id,
            current.turnId,
            current.key,
            current.request?.params.itemId,
            current.request?.params.questions ?? [
              current.title,
              current.row.options,
            ],
          ]);
          draft = edits.get(key) ?? {};
          edits.set(key, draft);
        }
        if (current.request)
          body.append(renderRequest(current.request, allowed, draft));
        else {
          const host = element("div");
          body.append(host);
          renderAsyncQuestions(
            host,
            [current.row],
            id,
            current.turnId,
            allowed,
            draft,
          );
        }
      }
    }
    $("earlier").hidden =
      !available ||
      data.complete ||
      Boolean(current) ||
      !(owner && isDecision(catalogStatus(owner)[0]));
    $("earlier").disabled = loading;
    $("next").hidden = !nextChoice();
    if (
      !current &&
      !chosen &&
      !loading &&
      !failure &&
      available &&
      !data.complete &&
      owner?.hasPendingAsyncQuestion &&
      fetchCheckpoint !== id
    )
      checkEarlier();
  }
  function open(matchesSession, query = "", target, question, trigger) {
    if (panel.open) return;
    const s = getState();
    if (!s) return;
    direct = target && { account: s.catalogAccount };
    inScope = matchesSession;
    filter.value = query;
    original = {
      id: s.mainId,
      side: s.selectedId !== s.mainId ? s.selectedId : null,
    };
    opener = trigger ?? document.activeElement;
    selected = null;
    chosen = chosenRequest = cardVersion = listVersion = null;
    choices = [];
    body.replaceChildren();
    setDirectory(null);
    panel.dataset.pane = "list";
    panel.toggleAttribute("data-direct", Boolean(direct));
    panel.showModal();
    if (target) {
      rows = [];
      selectRow(target, question);
    } else {
      sync();
      (list.querySelector("button") ?? $("close")).focus({ preventScroll: true });
    }
  }
  function close(restore = true) {
    if (!panel.open) return;
    onClose?.();
    const from = original;
    direct = null;
    panel.removeAttribute("data-direct");
    const current = getState();
    const wasSelected = selected?.id;
    generation++;
    cardEpoch++;
    selected =
      chosen =
      chosenRequest =
      original =
      projectionInputs =
      projected =
        null;
    choices = [];
    edits.clear();
    pickerItems = null;
    picker.replaceChildren();
    body.replaceChildren();
    list.replaceChildren();
    filter.value = "";
    committedFilter = enterChoice = undefined;
    pressed = null;
    clearTimeout(releaseTimer);
    panel.close();
    setDirectory(null);
    if (restore && wasSelected && current.selectedId === wasSelected && from)
      restoreOwner(from.id, from.side);
    const target = opener;
    const focusAfterClose = document.activeElement;
    if (restore && target?.isConnected)
      requestAnimationFrame(() => {
        if (
          !panel.open &&
          (document.activeElement === focusAfterClose || document.activeElement === document.body) &&
          target.isConnected &&
          target.getClientRects().length
        )
          target.focus({ preventScroll: true });
      });
    opener = null;
  }
  function plainFilterKey(event) {
    return !event.defaultPrevented && committedFilter === undefined && !isCompositionKey(event) &&
      !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  }
  filter.addEventListener("compositionstart", () => {
    committedFilter = filter.value;
    enterChoice = undefined;
  });
  filter.addEventListener("compositionend", () => {
    committedFilter = undefined;
    sync();
  });
  filter.oninput = (event) => {
    enterChoice = undefined;
    if (committedFilter === undefined && !event.isComposing) sync();
  };
  filter.onblur = () => { enterChoice = undefined; };
  filter.onkeydown = (event) => {
    if (!plainFilterKey(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      sync();
      list.querySelector(".inbox-entry")?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      const options = list.querySelectorAll(".inbox-entry");
      enterChoice = undefined;
      if (filter.value.trim() && options.length === 1)
        enterChoice = { id: options[0].dataset.inboxThread, account: draftOwner, query: filter.value };
    }
  };
  filter.onkeyup = (event) => {
    if (event.key !== "Enter") return;
    const choice = enterChoice;
    enterChoice = undefined;
    if (!choice || !plainFilterKey(event) ||
        choice.account !== getState().catalogAccount || choice.query !== filter.value) return;
    event.preventDefault();
    sync();
    if (rows.length === 1 && rows[0].row.id === choice.id) selectRow(rows[0].row);
  };
  function releaseEntry() {
    if (!pressed) return;
    pressed = null;
    clearTimeout(releaseTimer);
    sync();
  }
  const entryId = (target) =>
    target.closest("[data-inbox-thread]")?.dataset.inboxThread;
  list.addEventListener("pointerdown", (event) => {
    if (event.isPrimary && event.button === 0) {
      clearTimeout(releaseTimer);
      pressed = entryId(event.target);
    }
  });
  document.addEventListener(
    "pointerup",
    (event) => {
      if (!pressed || !event.isPrimary) return;
      if (!list.contains(event.target)) releaseEntry();
      // A touch can dispatch its compatibility click after a zero-delay timer.
      else if (event.pointerType !== "touch")
        releaseTimer = setTimeout(releaseEntry, 0);
    },
    true,
  );
  document.addEventListener("pointercancel", releaseEntry, true);
  list.addEventListener("keydown", releaseEntry);
  list.onclick = (event) => {
    const id = entryId(event.target);
    const original = pressed;
    releaseEntry();
    if (
      !id ||
      ((event.detail || event.pointerType) && original && original !== id)
    )
      return;
    selectRow(rows.find(({ row }) => row.id === id)?.row);
  };
  picker.onchange = () =>
    selectDecision(choices.find((c) => c.key === picker.value));
  $("earlier").onclick = checkEarlier;
  $("next").onclick = () => {
    const n = nextChoice();
    if (n?.choice) {
      selectDecision(n.choice);
      $("owner").focus({ preventScroll: true });
    } else if (n?.row) selectRow(n.row);
  };
  $("back").onclick = () => {
    panel.dataset.pane = "list";
    sync();
    onPaneChange?.();
    (
      list.querySelector('[aria-current="true"]') ??
      list.querySelector("button") ??
      $("close")
    ).focus({ preventScroll: true });
  };
  $("close").onclick = () => close();
  panel.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  return {
    open, close, sync,
    forgetRequest: (threadId, requestId) => edits.delete(formKey(threadId, requestId)),
    clearDrafts: () => edits.clear(),
  };
}

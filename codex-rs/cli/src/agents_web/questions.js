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

export function questionDetails(rows) {
  const list = document.createElement("dl");
  list.className = "transcript-questions";
  for (const row of rows) {
    const group = document.createElement("div");
    group.className = "transcript-question";
    const prompt = document.createElement("dt");
    prompt.className = "question-prompt";
    prompt.textContent = row.prompt;
    group.append(prompt);
    const values = row.answers?.filter((a) => a.trim()) ?? [];
    if (values.length) {
      for (const value of values) {
        const answer = document.createElement("dd");
        answer.className = "question-answer";
        answer.textContent = value;
        group.append(answer);
      }
    } else if (!row.answers?.length && row.options?.length) {
      const choices = document.createElement("dd");
      choices.className = "question-outcome";
      const options = document.createElement("ul");
      options.setAttribute("aria-label", "Suggested answers");
      for (const option of row.options) {
        const choice = document.createElement("li");
        choice.textContent = option;
        options.append(choice);
      }
      choices.append(options);
      group.append(choices);
    } else {
      const status = document.createElement("dd");
      status.className = "question-outcome";
      status.textContent =
        row.outcome ??
        (row.answers?.length ? "No answer provided" : "No answer recorded");
      group.append(status);
    }
    list.append(group);
  }
  return list;
}

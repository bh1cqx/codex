const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000001177";
const a = "plugin://notes@local?view=review&branch=one%2Ftwo";
const b = "plugin://notes@other?collection=blue";
const textPart = (text, spans = []) => ({
  type: "text",
  text,
  text_elements: spans,
});
const mention = (path, name = "notes") => ({ type: "mention", name, path });
function at(text, token, occurrence) {
  const start = text
    .split(token)
    .slice(0, occurrence + 1)
    .join(token).length;
  return {
    byteRange: {
      start: Buffer.byteLength(text.slice(0, start)),
      end: Buffer.byteLength(text.slice(0, start + token.length)),
    },
    placeholder: token,
  };
}
const twice = "🌿 Compare @notes with @notes";
const thrice = "Discuss @notes, @notes, and @notes";
const prompts = {
  tagged: [textPart(twice, [at(twice, "@notes", 1)]), mention(a)],
  ambiguous: [textPart("Legacy @notes with @notes"), mention(a)],
  linked: [textPart("Link [@notes](" + a + ") with literal @notes")],
  dollar: [textPart("Legacy $notes in context"), mention(a)],
  duplicate: [
    textPart(thrice, [at(thrice, "@notes", 0), at(thrice, "@notes", 2)]),
    mention(a),
    mention(b),
  ],
};
function check(input, text, targets, positions) {
  assert.equal(input[0].type, "text");
  assert.equal(input[0].text, text);
  assert.deepEqual(
    input.filter((p) => p.type === "mention"),
    targets.map((path) => mention(path)),
  );
  const spans = input[0].text_elements;
  assert.deepEqual(
    spans.map((s) => [s.byteRange.start, s.byteRange.end, s.placeholder]),
    positions.map(([token, idx]) => {
      const span = at(text, token, idx);
      return [span.byteRange.start, span.byteRange.end, token];
    }),
  );
  assert.equal(input.filter((p) => p.type === "skill").length, 0);
}

async function journey(browser, width) {
  const touch = width === 320;
  const ctx = await browser.newContext({
    viewport: { width, height: 820 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    let peer,
      owner = "a";
    const sends = [],
      requests = [];
    const queue = [];
    const recorded = Object.entries(prompts).map(([key, content], i) => ({
      id: "turn-" + key,
      status: "completed",
      items: [{ type: "userMessage", id: "prompt-" + key, content }],
      startedAt: key === "dollar" ? null : 100 + i,
    }));
    const repeated = "Review the @notes catalog";
    const recalledDates = ["2025-03-04T18:06:00Z", "2025-04-19T21:44:00Z"];
    for (const [i, date] of recalledDates.entries()) {
      recorded.push({
        id: "dated-turn-" + i, status: "completed", startedAt: Date.parse(date) / 1000,
        items: [{ id: "dated-prompt-" + i, type: "userMessage", content: [
          textPart(repeated, [at(repeated, "@notes", 0)]), mention(i ? b : a),
        ] }],
      });
    }
    const thread = {
      id: threadId,
      name: "Local plugin fixture",
      cwd: "/sample",
      source: "cli",
      updatedAt: 100,
      status: { type: "idle" },
      historyMode: "paginated",
      canAcceptDirectInput: true,
    };
    const listen = (frame) => {
      const { method, params, id } = frame;
      if (method === "web/terminal/open") {
        frame.peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        frame.peer.send(JSON.stringify({ method: "web/terminal/output", params: {
          data: Buffer.from("Terminal example\r\n$ ").toString("base64"),
        } }));
        return true;
      }
      if (["web/terminal/write", "web/terminal/resize", "web/terminal/ack"].includes(method)) {
        frame.peer.send(JSON.stringify({ id, result: {} }));
        return true;
      }
      peer = frame.peer;
      requests.push(method);
      let result;
      if (method === "web/catalogViews/owner")
        result = { owner: owner.repeat(64), accountPrincipal: true };
      else if (method === "thread/list")
        result = { data: [thread], nextCursor: null };
      else if (method === "thread/read" || method === "thread/resume")
        result = {
          thread,
          initialTurnsPage: { data: recorded, nextCursor: null },
        };
      else if (method === "thread/turns/list")
        result = { data: recorded, nextCursor: null };
      else if (method === "thread/items/list")
        result = {
          data:
            recorded
              .find((t) => t.id === params.turnId)
              ?.items.map((item) => ({ item })) || [],
          nextCursor: null,
        };
      else if (method === "thread/queue/list")
        result = { data: queue.slice(), nextCursor: null };
      else if (method === "thread/queue/delete") {
        const pos = queue.findIndex(
          (row) => row.id === params.queuedSubmissionId,
        );
        assert(pos >= 0);
        queue.splice(pos, 1);
        result = { deleted: true };
      } else if (
        ["turn/start", "turn/steer", "thread/queue/add"].includes(method)
      ) {
        sends.push({ method, input: params.input });
        if (method === "thread/queue/add") {
          const entry = {
            id: params.clientUserMessageId,
            clientUserMessageId: params.clientUserMessageId,
            input: params.input,
          };
          queue.push(entry);
          result = { queuedSubmission: entry };
        } else
          result = {
            turn: { id: "accepted", status: "inProgress", items: [] },
          };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      if (method === "thread/queue/add" || method === "thread/queue/delete")
        peer.send(
          JSON.stringify({
            method: "thread/queue/changed",
            params: { threadId },
          }),
        );
      return true;
    };
    await fixture([threadId], listen)(ctx);
    const p = await ctx.newPage();
    p.setDefaultTimeout(6500);
    const uri = origin + "/?thread=" + threadId + "&view=session#token=test";
    await p.goto(uri);
    const editor = p.locator("#message:enabled");
    await p.locator('#messages [data-item-id="prompt-tagged"]').waitFor();
    await editor.press("Control+r");
    const recallQuery = p.locator("#navigator-search");
    await recallQuery.fill("catalog");
    const dated = p.locator('#navigator-list [role="option"]');
    await dated.first().waitFor();
    assert.equal(await dated.count(), 2);
    for (const stamp of recalledDates) {
      const time = dated.locator(`time[datetime="${new Date(stamp).toISOString()}"]`);
      await time.waitFor();
      assert.match(await time.innerText(), /2025.*\d:\d{2}/);
      assert.match(await time.getAttribute("aria-label"), /^Turn started/);
    }
    const olderChoice = dated.filter({ has: p.locator(`time[datetime="${new Date(recalledDates[0]).toISOString()}"]`) });
    if (touch) await olderChoice.tap(); else await olderChoice.press("Enter");
    check((await submit()).input, repeated, [a], [["@notes", 0]]);
    async function recall(kind) {
      await editor.press("Control+r");
      const s = p.locator("#navigator-search");
      const term = {
        tagged: "Compare",
        ambiguous: "Legacy @notes",
        linked: "Link",
        dollar: "Legacy $notes",
        duplicate: "Discuss",
      }[kind];
      await s.fill(term);
      const option = p.locator('#navigator-list [role="option"]').first();
      await option.waitFor();
      if (kind === "dollar") assert.equal(await option.locator("time").count(), 0);
      if (touch) await option.tap();
      else await s.press("Enter");
      await p.locator("#navigator[open]").waitFor({ state: "hidden" });
    }
    async function submit(queue = false) {
      const start = sends.length;
      const button = p.locator(queue ? "#queue-message" : "#send");
      if (touch) await button.tap();
      else await button.click();
      await p.waitForFunction(
        () => document.getElementById("message").value === "",
      );
      assert.equal(sends.length, start + 1);
      return sends[start];
    }
    await editor.fill("Prior unbound text @notes");
    await recall("tagged");
    assert.equal(await editor.inputValue(), twice);
    await p.getByRole("button", { name: "Undo recall", exact: true }).click();
    assert.equal(await editor.inputValue(), "Prior unbound text @notes");
    await p.getByRole("button", { name: "Redo recall", exact: true }).click();
    // Restoring the original text must also restore which @notes was bound.
    const beforeTransfer = sends.length;
    await editor.press("Control+Backquote");
    await p.locator("#terminal-find-toggle").click();
    await p.locator("#terminal-find-query").fill("Terminal example");
    await p.getByRole("button", { name: "Add terminal selection to draft", exact: true }).click();
    await editor.press("Control+z");
    assert.equal(await editor.inputValue(), twice);
    await editor.press("Control+Shift+z");
    assert((await editor.inputValue()).endsWith("Terminal example\n" + "`".repeat(3)));
    await p.getByRole("button", { name: "Undo added output", exact: true }).click();
    assert.equal(sends.length, beforeTransfer);
    await editor.press("Control+Backquote");
    await editor.press("End");
    await editor.pressSequentially(" today");
    check((await submit()).input, twice + " today", [a], [["@notes", 1]]);
    await recall("tagged");
    await editor.evaluate((el) => {
      const at = el.value.lastIndexOf("@notes");
      el.setSelectionRange(at, at + 6);
    });
    await editor.press("Backspace");
    check((await submit()).input, "🌿 Compare @notes with ", [], []);
    await recall("ambiguous");
    await editor.fill("Legacy @notes with @notes again");
    check((await submit()).input, "Legacy @notes with @notes again", [a], []);
    await recall("ambiguous");
    await editor.evaluate((el) => {
      const i = el.value.indexOf("@notes");
      el.setSelectionRange(i, i + 6);
    });
    await editor.press("Backspace");
    check((await submit()).input, "Legacy  with @notes", [], []);
    await recall("linked");
    assert.equal(await editor.inputValue(), "Link @notes with literal @notes");
    await p.reload();
    await editor.waitFor();
    check(
      (await submit()).input,
      "Link @notes with literal @notes",
      [a],
      [["@notes", 0]],
    );
    await recall("dollar");
    check(
      (await submit()).input,
      "Legacy $notes in context",
      [a],
      [["$notes", 0]],
    );
    await recall("duplicate");
    await editor.press("Home");
    await editor.pressSequentially("🍀 ");
    check(
      (await submit()).input,
      "🍀 " + thrice,
      [a, b],
      [
        ["@notes", 0],
        ["@notes", 2],
      ],
    );
    await editor.fill(twice);
    await recall("tagged");
    await p.getByRole("button", { name: "Undo recall", exact: true }).click();
    check((await submit()).input, twice, [], []);
    await recall("linked");
    await editor.press("End");
    await editor.pressSequentially(" saved");
    const switched = p.waitForEvent("domcontentloaded");
    owner = "b";
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await switched;
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "");
    await editor.fill("Second account @notes");
    check((await submit()).input, "Second account @notes", [], []);
    const back = p.waitForEvent("domcontentloaded");
    owner = "a";
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await back;
    await editor.waitFor();
    assert.equal(
      await editor.inputValue(),
      "Link @notes with literal @notes saved",
    );
    peer.send(
      JSON.stringify({
        method: "turn/started",
        params: {
          threadId,
          turn: { id: "running", status: "inProgress", items: [] },
        },
      }),
    );
    await p.locator("#queue-message:enabled").waitFor();
    const queued = await submit(true);
    assert.equal(queued.method, "thread/queue/add");
    check(
      queued.input,
      "Link @notes with literal @notes saved",
      [a],
      [["@notes", 0]],
    );
    const box = p.locator("#queued");
    if (!(await box.evaluate((el) => el.open)))
      await box.locator("summary").click();
    await p.getByRole("button", { name: /^Remove queued message/ }).click();
    await p.waitForFunction(
      (value) => document.getElementById("message").value === value,
      "Link @notes with literal @notes saved",
    );
    await editor.evaluate((el) => {
      const start = el.value.indexOf("@notes");
      el.setSelectionRange(start, start + 6);
    });
    await editor.press("Backspace");
    const steered = await submit();
    assert.equal(steered.method, "turn/steer");
    check(steered.input, "Link  with literal @notes saved", [], []);
    assert(
      !requests.some(
        (m) =>
          m === "skills/list" ||
          m.startsWith("plugin/") ||
          m === "mcpServer/tool/call",
      ),
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) await journey(b, width);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});

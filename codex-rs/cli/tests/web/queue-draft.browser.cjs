const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEBoAAAAASUVORK5CYII=";
const recording = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==";
const text = (value) => ({ type: "text", text: value, text_elements: [] });
const item = (id, parts) => ({
  id,
  clientUserMessageId: `client-${id}`,
  input: parts,
});
const mention = {
  type: "mention",
  name: "sample-catalog",
  path: "app://sample-catalog",
};
const skill = {
  type: "skill",
  name: "review-sample",
  path: "/workspace/skills/review-sample/SKILL.md",
};
const firstPart = "  Use $review-sample to review the summary.  ";
const lastPart =
  "Include every recorded change, ".repeat(4) + "including the final one.  ";
const sourceText = firstPart + "\n\n" + lastPart;

function queueHost() {
  const rows = new Map([
      [first, []],
      [second, []],
    ]),
    peers = new Set(),
    unavailableQueues = new Set(),
    edits = [],
    deletions = [],
    added = [],
    turns = [];
  const changed = (threadId) => {
    for (const peer of peers)
      peer.send(
        JSON.stringify({
          method: "thread/queue/changed",
          params: { threadId },
        }),
      );
  };
  return {
    rows,
    deletions,
    edits,
    added,
    turns,
    unavailableQueues,
    changed,
    progress(threadId) {
      for (const peer of peers) peer.send(JSON.stringify({
        method: "item/started",
        params: { threadId, turnId: `active-${threadId}`, item: { id: "reply", type: "agentMessage", text: "Still working" } },
      }));
    },
    handle({ peer, id, method, params }) {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const tid = params?.threadId;
      const result = (value) =>
        peer.send(JSON.stringify({ id, result: value }));
      if (method === "initialize") {
        result({ userAgent: "codex/0.174.0" });
      } else if (method === "web/queue/edit") {
        const entry = rows
          .get(tid)
          .find((row) => row.id === params.queuedSubmissionId);
        assert.deepEqual(entry.input, params.expectedInput);
        edits.push(() => {
          let i = 0;
          for (const part of entry.input)
            if (part.type === "text" && !part.text_elements?.length)
              part.text = params.texts[i++];
          result({ updated: true });
          changed(tid);
        });
      } else if (method === "thread/resume") {
        result({
          thread: {
            id: tid,
            name: tid === first ? "Parser" : "Other session",
            cwd: "/workspace/example",
            status: { type: "active", activeFlags: [] },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [{ id: `active-${tid}`, status: "inProgress", items: [] }],
            nextCursor: null,
          },
        });
      } else if (method === "skills/list")
        result({
          data: [
            {
              cwd: "/workspace/example",
              skills: [{ ...skill, enabled: true }],
            },
          ],
        });
      else if (method === "thread/queue/list") {
        if (unavailableQueues.has(tid)) {
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Queue unavailable" },
            }),
          );
          return true;
        }
        const offset = Number(params.cursor ?? 0);
        const items = rows.get(tid);
        result({
          data: items.slice(offset, offset + params.limit),
          nextCursor:
            items.length > offset + params.limit
              ? String(offset + params.limit)
              : null,
        });
      } else if (method === "thread/queue/delete") {
        // A second client may change the queue before this request returns.
        deletions.push({
          threadId: tid,
          id: params.queuedSubmissionId,
          disconnect() {
            peer.close({ code: 1001 });
          },
          respond(outcome) {
            if (outcome === true) {
              rows.set(
                tid,
                rows
                  .get(tid)
                  .filter((row) => row.id !== params.queuedSubmissionId),
              );
              changed(tid);
            }
            if (outcome === "error")
              peer.send(
                JSON.stringify({
                  id,
                  error: {
                    code: -32000,
                    message: "Could not remove queued message",
                  },
                }),
              );
            else result({ deleted: outcome });
          },
        });
      } else if (method === "thread/queue/add") {
        added.push(params);
        const entry = {
          id: `added-${added.length}`,
          clientUserMessageId: params.clientUserMessageId,
          input: params.input,
        };
        rows.get(tid).push(entry);
        result({ queuedSubmission: entry });
        changed(tid);
      } else if (method === "turn/start" || method === "turn/steer") {
        turns.push(method);
        result({});
      } else return false;
      return true;
    },
  };
}
const composer = (p) => p.locator("#message");
const activeQueue = (p) => p.locator("#queued");
async function showQueue(p) {
  const queue = activeQueue(p);
  await queue.waitFor();
  if (!(await queue.evaluate((n) => n.open)))
    await queue.locator("summary").click();
}
async function value(p, expected) {
  await p.waitForFunction(
    (s) => document.getElementById("message").value === s,
    expected,
    { timeout: 3500 },
  );
}
async function selectThread(p, tid, mobile) {
  if (mobile) await p.locator("#back").tap();
  await p.locator(`.session-row[data-thread-id="${tid}"]`).click();
  await p
    .locator("#conversation-title")
    .getByText(tid === first ? "Parser" : "Other session", { exact: true })
    .waitFor();
}
async function longQueuePreview(browser) {
  const p = await browser.newPage();
  try {
    const host = queueHost(), prefix = "x".repeat(79) + "👩🏽‍💻" + "y".repeat(152), firstPart = prefix + "e\u0301" + " more".repeat(2048);
    const original = firstPart + "\r\nOriginal line\rTrailing line\r\n";
    const message = item("long", [text(original), text("Original ending")]);
    host.rows.get(first).push(message);
    await fixture([first, second], host.handle)(p);
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await showQueue(p);
    const preview = p.locator("#queued-list .queue-preview");
    const expected = prefix + "…";
    await p.waitForFunction(value => document.querySelector(".queue-preview")?.textContent === value, expected);
    assert.equal(await preview.getAttribute("title"), expected);
    assert.equal(await preview.getAttribute("aria-label"), "Read queued message: " + expected);
    const queued = p.locator("#queued-list li");
    for (const [selector, action] of [
      [".queue-edit", "Edit queued message "],
      [".queue-remove", "Move to draft — "],
      ['.queue-move[data-direction="earlier"]', "Move queued message earlier: "],
    ]) assert.equal(await queued.locator(selector).getAttribute("aria-label"), action + "x".repeat(79));
    await preview.click();
    const reader = p.getByRole("dialog", {name: "Queued message", exact: true});
    assert.equal(await reader.locator(".plain").first().textContent(), original);
    message.input[1].text = "Revised ending"; host.changed(first);
    await reader.getByText("Revised ending", {exact: true}).waitFor();
    await reader.getByRole("button", {name: "Close", exact: true}).click();
    await p.locator("#queued-list .queue-edit").click();
    const editor = p.getByRole("dialog", {name: "Edit queued message"});
    const fields = editor.locator("textarea");
    assert.equal(await fields.last().inputValue(), "Revised ending");
    const save = editor.getByRole("button", {name: "Save changes"});
    assert(await save.isDisabled());
    const displayed = await fields.first().inputValue();
    await fields.first().fill("Temporary correction");
    await fields.first().fill(displayed);
    assert(await save.isDisabled());
    await fields.last().fill("New ending");
    await save.click();
    assert.equal(host.edits.length, 1);
    host.edits[0]();
    await editor.waitFor({state: "hidden"});
    assert.deepEqual(message.input, [text(original), text("New ending")]);
  } finally { await p.close(); }
}
async function multipartQueueLabels(browser) {
  const p = await browser.newPage();
  try {
    const host = queueHost();
    const digest = "9a".repeat(32);
    const name = 'Meeting notes “Q4” "final".docx';
    const attached = path => "Attached file " + JSON.stringify(path);
    const full = attached("/" + "workspace/".repeat(30) + "attachments/prompt-" + digest + "/" + name);
    const windows = attached("C:\\Users\\writer\\attachments\\prompt-" + digest + "\\data.bin");
    const relative = attached("attachments/prompt-" + digest + "/notes");
    const ordinary = attached("/documents/notes.docx");
    const cases = [
      [[text(full)], name],
      [[text("Compare"), text(full), text(windows)], "Compare " + name + " data.bin"],
      [[text(relative)], relative],
      [[text(ordinary)], ordinary],
      [[text("Attached file \"unfinished")], "Attached file \"unfinished"],
      [[{...text(windows), text_elements:[{byteRange:{start:0, end:8}}]}], windows],
      [[text(" "), text(""), text("a\t "), {type:"mention", name:" label ", path:"/p"}, text("")], "   a\t   label  "],
      [[text("x".repeat(238)), text("a")], "x".repeat(238) + " a"],
      [[text("x".repeat(238)), text("ab")], "x".repeat(238) + "…"],
      [[text("x".repeat(238)), text("\u0301z")], "x".repeat(238) + "…"],
      [[{type:"localImage", path:"/tmp/example.png"}, {type:"localAudio"}], "/tmp/example.png local Audio"],
    ];
    cases.push([[text(full), text("Review"), text(windows), text("Keep\r\nthese lines")],
      name + " Review data.bin Keep\r\nthese lines"]);
    host.rows.get(first).push(...cases.map(([input],i) => item("edge-"+i,input)));
    await fixture([first, second], host.handle)(p);
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await showQueue(p);
    const labels=p.locator("#queued-list .queue-preview");
    await p.waitForFunction(n=>document.querySelectorAll("#queued-list .queue-preview").length===n,cases.length);
    assert.deepEqual(await labels.allTextContents(), cases.map(c=>c[1]));
    const edit = i => p.locator(`#queued-list li[data-queue-id="edge-${i}"] .queue-edit`);
    assert(await edit(0).isHidden(), "a document alone has no editable text");
    assert(await edit(5).isHidden(), "annotated text is retained");
    assert(await edit(2).isVisible() && await edit(3).isVisible(), "ordinary path mentions remain editable");
    await edit(1).click();
    const editor=p.getByRole("dialog",{name:"Edit queued message"});
    const message=editor.getByRole("textbox");
    assert.equal(await message.count(),1);
    await expect(message).toHaveValue("Compare");
    await expect(editor.getByText("File retained · "+name,{exact:true})).toBeVisible();
    await expect(editor.getByText("File retained · data.bin",{exact:true})).toBeVisible();
    assert(!(await editor.innerText()).includes(digest));
    await message.fill("Compare the documents again.");
    await editor.getByRole("button",{name:"Save changes"}).click();
    await expect.poll(()=>host.edits.length).toBe(1);
    host.edits[0]();
    await expect(editor).toBeHidden();
    assert.deepEqual(host.rows.get(first)[1].input,[text("Compare the documents again."),text(full),text(windows)]);
    const mixed = cases.length - 1;
    await edit(mixed).click();
    await expect(editor.getByRole("textbox")).toHaveCount(2);
    await editor.getByRole("textbox").first().fill("");
    await editor.getByRole("button",{name:"Save changes"}).click();
    await expect.poll(()=>host.edits.length).toBe(2);
    host.edits[1]();
    await expect(editor).toBeHidden();
    assert.deepEqual(host.rows.get(first)[mixed].input,[text(full),text(""),text(windows),text("Keep\r\nthese lines")]);

    await p.getByRole("button", {name:"Read queued message: " + name, exact:true}).click();
    const reader = p.getByRole("dialog", {name:"Queued message", exact:true});
    assert.equal(await reader.locator(".plain").first().textContent(), full);
  } finally {
    await p.close();
  }
}

async function disconnectedQueueEdit(browser, nextOwner) {
  const page = await browser.newPage();
  try {
    const queue = queueHost(), queued = item("retained", [text("Original queued text"), text("Removed paragraph")]);
    queue.rows.get(first).push(queued);
    let peer, owner = "a", connections = 0;
    const ownerReads = [];
    await fixture([first, second], request => {
      peer = request.peer;
      if (request.method === "initialize") connections++;
      if (request.method === "web/catalogViews/owner") {
        ownerReads.push(owner);
        peer.send(JSON.stringify({ id: request.id, result: { owner: owner.repeat(64), accountPrincipal: true } }));
        return true;
      }
      return queue.handle(request);
    })(page);
    await page.goto(`${origin}/?thread=${first}#token=test`);
    await showQueue(page);
    const edit = page.locator("#queued-list .queue-edit");
    const editor = page.getByRole("dialog", {name:"Edit queued message"});
    await edit.click();
    const fields = editor.getByRole("textbox"), correction = "Keep this local correction";
    await fields.first().fill(correction);
    await fields.last().fill("");
    await page.waitForFunction(() => !document.querySelector('#dialog button[type="submit"]').disabled);
    queued.input[0].text = "Another client changed this message";
    owner = nextOwner;
    peer.close({code:1001});
    await editor.waitFor({state:"hidden"});
    await page.waitForFunction(() => document.getElementById("connection").dataset.state === "connected");
    await edit.waitFor();
    const review = page.locator("#reconnect-review");
    if (nextOwner === "a") {
      await review.getByText("Review saved edits", {exact:true}).click({timeout:4000});
      const copy = page.locator("#reconnect-inputs").getByRole("textbox", {name:"Unsubmitted queue edit 1"});
      assert.equal(await copy.inputValue(), correction);
      assert(await copy.evaluate(node => node.readOnly));
      assert.equal(await page.locator("#reconnect-inputs").getByRole("textbox", {name:"Unsubmitted queue edit 2"}).inputValue(), "");
      await page.locator("#reconnect-later").click();
    } else {
      await page.locator(".queue-preview").filter({hasText:"Another client changed this message"}).waitFor();
      assert(await review.isHidden());
    }
    assert.equal(connections, 2);
    assert(ownerReads.includes("a"));
    await edit.click();
    assert.equal(await fields.first().inputValue(), "Another client changed this message");
    assert.equal(await fields.last().inputValue(), "Removed paragraph");
    assert.deepEqual([queue.edits,queue.added,queue.turns], [[],[],[]]);
  } finally { await page.close(); }
}
async function run(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const h = queueHost(),
      p = await ctx.newPage();
    await fixture([first, second], h.handle)(p);
    h.rows
      .get(first)
      .push(
        item("a", [
          text(firstPart),
          text(""),
          text(lastPart),
          { type: "image", url: png },
          mention,
          skill,
        ]),
      );
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await p.locator("#queued-count").filter({ hasText: "Queued (1)" }).waitFor();
    assert.equal(await p.locator("#queued-list li").count(), 0);
    await showQueue(p);
    const click = (n) => (mobile ? n.tap() : n.click());
    await composer(p).fill("An existing first draft");
    const source = h.rows.get(first)[0];
    const untouched = structuredClone(source.input);
    const locked = {
      ...text("formatted reference"),
      text_elements: [{ byteRange: { start: 0, end: 9 } }],
    };
    source.input.push(locked);
    h.changed(first);
    const activate = (loc) => (mobile ? loc.tap() : loc.press("Enter"));
    const labels = p.locator("#queued-list .queue-preview");
    const reader = p.getByRole("dialog", { name: "Queued message", exact: true });
    await activate(labels.first());
    await reader.getByText("formatted reference", { exact: true }).waitFor();
    assert.equal(await reader.locator(".plain").first().textContent(), firstPart);
    assert.equal(await reader.locator(".plain").nth(2).textContent(), lastPart);
    assert.equal(await reader.getByRole("img", { name: "Attached image" }).count(), 1);
    assert((await reader.innerText()).includes(mention.path));
    assert(!(await reader.innerText()).includes("base64"));
    await p.evaluate(() => {
      window.queuedCopies = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: async value => window.queuedCopies.push(value) },
      });
    });
    const copy = reader.getByRole("button", { name: "Copy text", exact: true });
    await activate(copy);
    assert.deepEqual(await p.evaluate(() => window.queuedCopies), [sourceText + "\n\n" + locked.text]);
    const originalPreview = locked.text;
    source.input.at(-1).text = "Updated formatted reference";
    h.changed(first);
    await reader.getByText("Updated formatted reference", { exact: true }).waitFor();
    await activate(copy);
    assert.deepEqual(await p.evaluate(() => window.queuedCopies), [
      sourceText + "\n\n" + originalPreview, sourceText + "\n\nUpdated formatted reference",
    ]);
    assert.deepEqual([h.edits, h.deletions, h.turns], [[], [], []]);
    await value(p, "An existing first draft");
    await p.evaluate(() => {
      navigator.clipboard.writeText = () => new Promise((_, reject) => {
        window.denyQueuedCopy = () => reject(new Error("Clipboard unavailable"));
      });
    });
    await activate(copy);
    await activate(reader.getByRole("button", { name: "Close" }));
    await reader.waitFor({ state: "hidden" });
    await p.waitForFunction(() => document.activeElement.matches(".queue-preview"));
    await activate(labels.first());
    await p.evaluate(() => window.denyQueuedCopy());
    assert(await reader.isVisible());
    await p.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); }; });
    await activate(copy);
    const fallback = p.getByRole("dialog", { name: "Clipboard unavailable", exact: true });
    const manual = fallback.getByRole("textbox");
    assert.equal(await manual.inputValue(), sourceText + "\n\nUpdated formatted reference");
    await activate(fallback.getByRole("button", { name: "Close" }));
    await fallback.waitFor({ state: "hidden" });
    source.input.at(-1).text = originalPreview;
    h.changed(first);
    const readOnly = item("read-only", [
      locked,
      { type: "audio", url: recording },
      { type: "audio", fileId: "other-recording" },
      { type: "audio", url: recording },
    ]);
    h.rows.get(first).push(readOnly);
    h.changed(first);
    const otherRow = p.locator('#queued-list li[data-queue-id="read-only"]');
    await activate(otherRow.getByRole("button", { name: /^Read queued message/ }));
    await reader.getByText(originalPreview, { exact: true }).waitFor();
    for (const number of [1, 2]) {
      const player = reader.locator(`audio[aria-label="Audio recording ${number}"]`);
      assert.equal(await player.getAttribute("src", { timeout: 3000 }), recording);
      assert.equal(await player.getAttribute("preload"), "none");
      const download = reader.getByRole("link", { name: `Download recording ${number}` });
      assert.equal(await download.getAttribute("href"), recording);
      assert.equal(await download.getAttribute("download"), `recording-${number}.wav`);
    }
    assert(await reader.getByText("Audio · other-recording", { exact: true }).isVisible());
    assert(await otherRow.locator(".queue-edit").isHidden());
    h.rows.get(first).pop();
    await p.evaluate(() => {
      const modal = document.querySelector("#dialog");
      modal.addEventListener("close", () => {
        document.querySelector("#queued-list .queue-edit:not([hidden])").focus({ preventScroll: true });
      }, { capture: true, once: true });
    });
    h.changed(first);
    await reader.waitFor({ state: "hidden" });
    await p.waitForFunction(() => document.activeElement.matches(".queue-edit"), null, {timeout: 4000});
    assert.deepEqual([h.edits, h.deletions, h.turns], [[], [], []]);
    await value(p, "An existing first draft");
    const edit = p.getByRole("button", { name: /^Edit queued message/ });
    await activate(edit);
    const editor = p.getByRole("dialog", { name: "Edit queued message" });
    await editor.waitFor();
    const fields = editor.getByRole("textbox");
    assert.equal(await fields.count(), 3);
    assert.equal(await fields.first().inputValue(), firstPart);
    await fields.first().fill("Correct the sample summary.");
    await fields.first().evaluate(field => {
      window.queueEditorMutations = 0;
      new MutationObserver(records => window.queueEditorMutations += records.length)
        .observe(field, { attributes: true, attributeFilter: ["readonly"] });
    });
    h.progress(first);
    await p.locator('[data-item-id="reply"]').getByText("Still working", { exact: true }).waitFor({ state: "attached" });
    assert.equal(await p.evaluate(() => window.queueEditorMutations), 0);
    await activate(editor.getByRole("button", { name: "Save changes" }));
    await fields.first().press("End");
    await p.keyboard.type(" a later change");
    assert.equal(await fields.first().inputValue(), "Correct the sample summary.");
    assert.deepEqual(
      await fields.evaluateAll((items) => items.map((field) => field.readOnly)),
      [true, true, true],
    );
    assert(await editor.getByRole("button", { name: "Cancel" }).isEnabled());
    assert.equal(h.edits.length, 1);
    h.edits[0]();
    await editor.waitFor({ state: "hidden" });
    assert.deepEqual(source.input.slice(1), [...untouched.slice(1), locked]);
    await value(p, "An existing first draft");
    assert.equal(h.deletions.length, 0);
    await labels.filter({ hasText: "Correct the sample summary." }).waitFor();

    await activate(edit);
    await fields.first().fill("My corrections");
    source.input = [text("Another editor’s correction"), ...source.input.slice(1)];
    h.changed(first);
    await editor.getByRole("status").getByText(/already started/).waitFor();
    assert(await editor.getByRole("button", { name: "Save changes" }).isDisabled());
    assert.equal(await fields.first().inputValue(), "My corrections");
    await activate(editor.getByRole("button", { name: "Cancel" }));
    source.input = untouched;
    h.changed(first);
    await composer(p).fill("");
    await p.getByRole("button", { name: /^Move to draft/ }).waitFor();
    const remove = () =>
      p
        .locator("#queued-list")
        .getByRole("button", { name: /^Move to draft/ })
        .first();
    async function removeAndHold(index) {
      await showQueue(p);
      await click(remove());
      await p.waitForFunction(
        () => !!document.querySelector("#queued-list button:disabled"),
      );
      assert.equal(h.deletions.length, index + 1);
      return h.deletions[index];
    }
    const firstRemoval = await removeAndHold(0);
    assert.deepEqual([firstRemoval.threadId, firstRemoval.id], [first, "a"]);
    await remove().evaluate((n) => n.click());
    assert.equal(h.deletions.length, 1);
    await value(p, "");
    assert.equal(await p.locator("#attachments li").count(), 0);
    firstRemoval.respond(true);
    await value(p, sourceText);
    await p.locator("#attachments li").nth(2).waitFor();
    await activeQueue(p).waitFor({ state: "hidden" });
    const edited = sourceText + "\nKeep this edit.";
    await composer(p).fill(edited);
    await p.reload();
    await value(p, edited);
    await p.locator("#attachments li").nth(2).waitFor();
    await click(p.locator("#queue-message"));
    await value(p, "");
    await showQueue(p);
    assert.equal(h.added.length, 1);
    assert.equal(h.added[0].threadId, first);
    assert.deepEqual(
      h.added[0].input
        .filter((part) => part.type === "text")
        .map((part) => part.text),
      [edited],
    );
    assert.deepEqual(
      h.added[0].input.filter((part) => part.type !== "text"),
      [{ type: "image", url: png }, mention, skill],
    );
    assert.deepEqual(h.turns, []);
    assert.equal(await p.locator("#attachments li").count(), 0);

    await composer(p).fill("A first draft");
    const moving = await removeAndHold(1);
    await composer(p).fill("A newer draft while removing");
    await selectThread(p, second, mobile);
    await composer(p).fill("Belongs to the other session");
    moving.respond(true);
    await value(p, "Belongs to the other session");
    assert.equal(await p.locator("#attachments li").count(), 0);
    await selectThread(p, first, mobile);
    const restored = "A newer draft while removing\n\n" + edited;
    await value(p, restored);
    await p.locator("#attachments li").nth(2).waitFor();
    await selectThread(p, second, mobile);
    await value(p, "Belongs to the other session");
    h.rows.get(second).push(item("b", [text("Keep queued until confirmed")]));
    h.changed(second);
    const failed = await removeAndHold(2);
    failed.respond("error");
    await p.locator("#notice").waitFor();
    await value(p, "Belongs to the other session");
    await click(p.getByRole("button", { name: "Dismiss notice" }));
    await remove().waitFor();
    const taken = await removeAndHold(3);
    h.rows.set(second, []);
    h.changed(second);
    await activeQueue(p).waitFor({ state: "hidden" });
    taken.respond(false);
    await value(p, "Belongs to the other session");
    await selectThread(p, first, mobile);
    await value(p, restored);
    assert.equal(await p.locator("#attachments li").count(), 3);
    await selectThread(p, second, mobile);
    await composer(p).fill("");
    const pathText = "/docs/index.md needs an update";
    h.rows.get(second).push(item("slash", [text(pathText)]));
    h.changed(second);
    const pathRemoval = await removeAndHold(4);
    pathRemoval.respond(true);
    await value(p, pathText);
    await click(p.locator("#queue-message"));
    await value(p, "");
    await showQueue(p);
    assert.equal(h.added[1].threadId, second);
    assert.deepEqual(
      h.added[1].input.map((v) => v.text),
      [pathText],
    );
    assert.deepEqual(h.turns, []);
    assert.equal(h.added.length, 2);
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    const recovery = p.locator("#side-draft-recovery");
    const contents = [
      text("Restore after reconnect"),
      { type: "image", url: png },
      mention,
    ];
    h.rows.set(second, [item("accepted", contents)]);
    h.changed(second);
    await composer(p).fill("Keep my newer draft");
    const lost = await removeAndHold(5);
    await selectThread(p, first, mobile);
    h.rows.set(second, []);
    lost.disconnect();
    await p.waitForFunction(
      () =>
        document.querySelector("#connection").dataset.state === "disconnected",
    );
    await p.waitForFunction(
      () => document.querySelector("#connection").dataset.state === "connected",
    );
    await value(p, restored);
    assert(!(await recovery.isVisible()));
    await selectThread(p, second, mobile);
    await recovery.waitFor();
    await recovery.locator("summary").click();
    assert.match(await recovery.innerText(), /Restore after reconnect/);
    await click(recovery.getByRole("button", { name: "Add to draft" }));
    await value(p, "Keep my newer draft\n\nRestore after reconnect");
    assert.equal(await p.locator("#attachments li").count(), 2);

    h.rows.set(second, [item("retained", contents)]);
    h.changed(second);
    await removeAndHold(6);
    h.rows.set(second, [
      ...Array.from({ length: 50 }, (_, i) =>
        item(`prior-${i}`, [text(`Other ${i}`)]),
      ),
      item("retained", contents),
    ]);
    await p.reload();
    await p.locator("#queued-count").filter({ hasText: "Queued (51)" }).waitFor();
    assert.equal(await p.locator("#queued-list li").count(), 0);
    await showQueue(p);
    await p
      .locator("#queued-list")
      .getByText("Restore after reconnect", { exact: false })
      .waitFor({ state: "attached" });
    assert(
      !(await recovery.isVisible()),
      "A queued message on a later page must stay queued",
    );
    h.rows.set(second, [item("reloaded", contents)]);
    h.changed(second);
    await removeAndHold(7);
    h.rows.set(second, []);
    await p.reload();
    await recovery.waitFor();
    await recovery.locator("summary").click();
    await click(recovery.getByRole("button", { name: "Add to draft" }));
    await value(
      p,
      "Keep my newer draft\n\nRestore after reconnect\n\nRestore after reconnect",
    );
    assert.deepEqual(
      await p.locator("#attachments .attachment-name").allTextContents(),
      ["Image", mention.name, "Image", mention.name],
    );
    h.rows.set(second, [item("large", contents)]);
    h.changed(second);
    await p.evaluate(() => {
      const store = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (
          key === "codex-pending-side-drafts" &&
          value.includes("data:image/")
        )
          throw new DOMException("Storage full", "QuotaExceededError");
        return store.call(this, key, value);
      };
    });
    await removeAndHold(8);
    h.rows.set(second, []);
    await p.reload();
    await recovery.waitFor();
    await recovery.locator("summary").click();
    assert.match(await recovery.innerText(), /Reattach Image/);
    await click(recovery.getByRole("button", { name: "Add to draft" }));
    assert.deepEqual(
      await p.locator("#attachments .attachment-name").allTextContents(),
      ["Image", mention.name, "Image", mention.name, mention.name],
    );
    h.rows.set(second, [item("still-queued", contents)]);
    h.changed(second);
    const unavailable = await removeAndHold(9);
    h.unavailableQueues.add(second);
    unavailable.disconnect();
    await recovery
      .getByText("Could not check the queue.")
      .waitFor({ timeout: 5500 });
    assert(
      await recovery.getByRole("button", { name: "Copy text" }).isVisible(),
    );
    assert.equal(
      await recovery.getByRole("button", { name: "Add to draft" }).count(),
      0,
    );
    h.unavailableQueues.delete(second);
    await click(recovery.getByRole("button", { name: "Retry queue check" }));
    await recovery.waitFor({ state: "hidden" });
    await showQueue(p);
    assert.equal(await remove().count(), 1);

    await p.evaluate(() => {
      for (const method of ["getItem", "setItem", "removeItem"])
        Storage.prototype[method] = () => {
          throw new DOMException("Storage disabled", "SecurityError");
        };
    });
    await composer(p).fill("Earlier draft");
    const confirmed = await removeAndHold(10);
    confirmed.respond(true);
    await value(p, "Earlier draft\n\nRestore after reconnect");
    h.rows.set(second, [item("memory", [text("Recovered in this tab")])]);
    h.changed(second);
    const inMemory = await removeAndHold(11);
    h.rows.set(second, []);
    inMemory.disconnect();
    await recovery.waitFor();
    if (mobile) {
      const notice = p.locator("#notice");
      await notice.waitFor();
      const banner = await notice.boundingBox();
      const workspace = await p.locator("#workspace").boundingBox();
      assert(
        banner.y >= workspace.y + workspace.height - 1,
        "The disconnect notice must leave the conversation controls reachable",
      );
    }
    if (!(await recovery.evaluate((node) => node.open)))
      await recovery.locator("summary").click();
    await click(recovery.getByRole("button", { name: "Add to draft" }));
    await value(
      p,
      "Earlier draft\n\nRestore after reconnect\n\nRecovered in this tab",
    );
    await recovery.waitFor({ state: "hidden" });
    assert.equal(
      await p
        .locator("#notice")
        .evaluate((el) => getComputedStyle(el).position),
      "fixed",
    );
    assert.deepEqual(h.turns, []);
    assert.equal(h.added.length, 2);
  } finally {
    await ctx.close();
  }
}
async function queueDuringRestart(browser) {
  const page = await browser.newPage();
  try {
    const thread = { id: first, name: "Project", source: "cli", cwd: "/project", ephemeral: false,
      updatedAt: 10, status: {type: "idle"}, historyMode: "paginated", canAcceptDirectInput: true };
    const rows = [], starts = [];
    const firstList = Promise.withResolvers();
    const history = Promise.withResolvers();
    let waitingForHistory = false, delivered = null, queueUnavailable = false;
    await fixture([first], ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({id, result}));
      const reject = error => peer.send(JSON.stringify({id, error}));
      if (method === "thread/resume" && (!starts.length || delivered))
        reply({thread, initialTurnsPage: {data: delivered ? [delivered] : [], nextCursor: null}});
      else if (method === "thread/resume" || method === "turn/start") {
        if (method === "turn/start") starts.push(params);
        reject({code: -32600, message: "Server is draining; retry after reconnecting", data: {reason: "serverShuttingDown", queueDuringDrain: true}});
      } else if (method === "thread/read") reply({thread});
      else if (method === "thread/turns/list" && starts.length && !delivered) {
        waitingForHistory = true;
        void history.promise.then(() => reply({data:[], nextCursor:null}));
      }
      else if (method === "thread/list" && params.includedThreadIds)
        reply({data: params.currentAccountOnly && !params.archived ? [thread] : [], nextCursor: null});
      else if (method === "thread/queue/list") {
        const list = () => queueUnavailable
          ? reject({code: -32000, message: "Queue unavailable"})
          : reply({data: rows, nextCursor: null});
        if (rows.length) void firstList.promise.then(list);
        else list();
      }
      else if (method === "thread/queue/add") {
        if (params.input[0].text === "Keep this draft") reject({code: -32000, message: "Queue storage unavailable"});
        else if (params.input[0].text === "Delivered before reconnect") {
          delivered = {id:"delivered",status:"completed",items:[
            {id:"prompt",type:"userMessage",clientId:params.clientUserMessageId,content:params.input},
          ]};
          peer.close();
        } else {
          const queuedSubmission = {...params, id: "queued-" + rows.length};
          rows.push(queuedSubmission);
          reply({queuedSubmission});
        }
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + first + "#token=test");
    const draft = page.locator("#message:enabled"), send = page.locator("#send");
    await draft.fill("Continue after restart");
    await send.click();
    await send.filter({hasText: "Queue"}).waitFor();
    await expect(page.locator("#row-feedback")).toHaveText("Queued in session “Project”.");
    await expect(page.locator("#queued")).toBeHidden();
    firstList.resolve();
    await page.locator("#queued-count").filter({hasText: "Queued (1)"}).waitFor();
    const restartHint = page.locator("#composer-status").getByText("Finishing active turns. You can queue prompts here.", { exact: true });
    await restartHint.waitFor();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].clientUserMessageId, rows[0].clientUserMessageId);
    queueUnavailable = true;
    await page.reload();
    await send.filter({hasText: "Queue"}).waitFor();
    await expect.poll(() => waitingForHistory).toBe(true);
    const retry = page.getByRole("button", {name: "Retry queue", exact: true});
    await expect(retry).toBeVisible();
    await expect(page.locator("#queued")).toBeHidden();
    await draft.fill("Queue before history");
    await retry.click();
    await expect(retry).toBeEnabled();
    queueUnavailable = false;
    await retry.click();
    await expect(page.locator("#queued-count")).toHaveText("Queued (1)");
    await expect(retry).toBeHidden();
    await expect(draft).toHaveValue("Queue before history");
    assert.equal(starts.length, 1);
    await send.click();
    await expect(page.locator("#queued-count")).toHaveText("Queued (2)");
    history.resolve();
    await draft.fill("Keep this draft");
    await draft.press("Control+Enter");
    await page.locator("#notice").filter({hasText: "Queue storage unavailable"}).waitFor();
    assert.equal(await draft.inputValue(), "Keep this draft");
    await expect(page.locator("#row-feedback")).toBeHidden();
    const chooser = page.waitForEvent("filechooser");
    await page.locator("#attach-image").click();
    await (await chooser).setFiles({name: "note.png", mimeType: "image/png", buffer: Buffer.from(png.split(",")[1], "base64")});
    await page.locator("#attachments button").first().waitFor();
    await draft.fill("A second task");
    await draft.press("Control+Enter");
    await page.locator("#queued-count").filter({hasText: "Queued (3)"}).waitFor();
    assert(rows[2].input.some(part => part.type === "image" && part.url.startsWith("data:image/png;base64,")));
    assert.equal(starts.length, 1);
    assert.deepEqual(rows.map(row => row.input[0].text), ["Continue after restart", "Queue before history", "A second task"]);
    await draft.fill("Delivered before reconnect");
    await draft.press("Control+Enter");
    await send.filter({hasText:"Send"}).waitFor();
    await page.locator('[data-item-id="prompt"]').waitFor({state:"attached"});
    assert(await restartHint.isHidden());
    assert(!await page.locator("#side-draft-recovery").isVisible());
    assert.equal(starts.length, 1);
  } finally {
    await page.close();
  }
}

async function copyQueueCommand(browser) {
  const page = await browser.newPage();
  try {
    const host = queueHost();
    const opaque = "review note 'two' ${name}";
    const rows = [item("queue-42", [text("First prompt")]), item(opaque, [text("Second prompt")])];
    host.rows.set(first, rows);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {configurable:true, value:{
        writeText: async command => { window.queueCommand = command; },
      }});
    });
    await fixture([first], host.handle)(page);
    await page.goto(origin + "/?thread=" + first + "#token=test");
    await showQueue(page);
    const reader = page.getByRole("dialog", {name:"Queued message", exact:true});
    const copy = reader.getByRole("button", {name:"Copy CLI command"});
    await page.locator("#queued-list .queue-preview").first().click();
    await copy.click();
    assert.equal(await page.evaluate(()=>window.queueCommand),
      "ccx queue --thread " + first + " --list --id=queue-42");
    await reader.getByRole("button", {name:"Close", exact:true}).click();
    await page.locator("#queued-list .queue-preview").last().click();
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("Unavailable"); }; });
    await copy.click();
    const manual = page.getByRole("dialog", {name:"Clipboard unavailable"});
    await expect(manual.getByRole("textbox")).toHaveValue(
      "ccx queue --thread " + first + " --list --id='review note '\"'\"'two'\"'\"' ${name}'");
    host.rows.set(first, []);
    host.changed(first);
    await expect(manual).toBeHidden();
    assert.deepEqual([host.edits,host.deletions,host.turns],[[],[],[]]);
  } finally { await page.close(); }
}

async function deferredQueueReader(browser) {
  const page = await browser.newPage(), host = queueHost(), reads = [];
  const revision = suffix => suffix.repeat(64);
  let entry = { ...item("media", [text("First message"), { type:"image" }, { type:"audio" }]),
    webInputRevision:revision("a") };
  try {
    await fixture([first], q => {
      const {peer, id, method, params} = q;
      const reply = result => peer.send(JSON.stringify({id,result}));
      if (method === "initialize") reply({userAgent:"codex/0.181.0",webQueuePreview:true});
      else if (method === "thread/queue/list") reply({data:entry ? [entry] : [],nextCursor:null});
      else if (method === "web/queue/read") {
        assert.equal(params.threadId,first);assert.equal(params.queuedSubmissionId,"media");
        assert.equal(params.expectedRevision,entry.webInputRevision);
        reads.push({reply: input=>reply({input}), fail: ()=>peer.send(JSON.stringify({
          id,error:{code:-32000,message:"The queued attachment is temporarily unavailable."},
        }))});
      } else return host.handle(q);
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + first + "#token=test");
    await showQueue(page);
    const preview=page.locator("#queued-list .queue-preview");
    await expect(preview).toHaveText(/First message/);assert.equal(reads.length,0);
    await composer(page).fill("Retain this draft");
    await preview.click();
    const reader = page.getByRole("dialog",{name:"Queued message",exact:true});
    await expect(reader.locator(".plain")).toHaveText("First message");
    await expect.poll(()=>reads.length).toBe(1);
    const play = [ { type:"image", url:png }, { type:"audio", url:recording } ];
    await expect(reader.getByRole("img")).toHaveCount(0);
    entry = { ...entry, input:[text("Updated message"),{type:"image"},{type:"audio"}],
      webInputRevision:revision("b") };
    host.changed(first);
    await expect.poll(()=>reads.length).toBe(2);
    reads[0].reply([text("First message"),...play]);
    await expect(reader.locator(".plain")).toHaveText("Updated message");
    await expect(reader.getByRole("img")).toHaveCount(0);
    reads[1].fail();
    await reader.getByRole("button",{name:"Retry attachments"}).click();
    await expect.poll(()=>reads.length).toBe(3);
    reads[2].reply([text("Updated message"),...play]);
    await expect(reader.getByRole("img",{name:"Attached image"})).toHaveAttribute("src",png);
    await expect(reader.getByRole("link",{name:"Download recording 1"})).toHaveAttribute("href",recording);
    host.changed(first);
    await reader.getByRole("button",{name:"Close",exact:true}).click();
    await expect(preview).toBeFocused();
    await preview.press("Enter");
    await expect.poll(()=>reads.length).toBe(4);
    entry=null;host.changed(first);await expect(reader).toBeHidden();
    reads[3].reply([text("Updated message"),...play]);
    await expect(reader).toBeHidden();await expect(composer(page)).toHaveValue("Retain this draft");
  } finally { await page.close(); }
}

(async () => {
  const browser = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    await longQueuePreview(browser);
    await multipartQueueLabels(browser);
    for (const owner of ["a", "b"]) await disconnectedQueueEdit(browser, owner);
    await copyQueueCommand(browser);
    await deferredQueueReader(browser);
    await queueDuringRestart(browser);
    for (const mobile of [false, true]) await run(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

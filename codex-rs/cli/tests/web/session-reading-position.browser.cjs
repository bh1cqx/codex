const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, other] = [1, 2].map(
  (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
);
const records = [main, other].map((id, i) => ({
  id,
  name: i ? "Other session" : "Reading session",
  cwd: "/fixture",
  source: "cli",
  status: { type: "idle" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
const makeTurns = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `turn-${count - i}`,
    status: "completed",
    items: [
      {
        id: `answer-${count - i}`,
        type: "agentMessage",
        phase: "final_answer",
        text:
          `Answer ${count - i}. ` +
          "Read the paragraph before comparing the next section. ".repeat(20),
      },
    ],
  }));
const settle = (p) =>
  p.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
async function verify(browser, phone, mode) {
  const p = await browser.newPage({
    viewport: {
      width: phone ? (mode.startsWith("deep") ? 320 : 390) : 1280,
      height: 800,
    },
    hasTouch: phone,
    isMobile: phone,
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(5000);
  const count = mode.startsWith("deep") ? 160 : 40;
  const turns = makeTurns(count);
  const writerTail = mode === "writer-command-tail";
  const atTail = mode === "command-tail" || mode === "command-focused-tail" || writerTail;
  const command = mode === "command" || mode === "command-retry" || atTail;
  const output = command && Array.from({ length: 120 }, (_, i) => `Line ${i} ${"detail ".repeat(32)}`).join("\n");
  if (atTail) turns[0].items[0].text = mode !== "command-focused-tail" ? "Done." :
    Array.from({ length: 6 }, (_, i) => `Later paragraph ${i}.`).join("\n\n");
  const commandTurn = turns[atTail ? 0 : 4];
  if (command) commandTurn.items.unshift({
    id: "report", type: "commandExecution", command: "cat report", cwd: "/fixture",
    commandActions: [], status: "completed", exitCode: 0, completedAtMs: 1000,
    aggregatedOutput: null, webOutputDeferred: true,
  });
  const savedWriter = mode === "reopen" || mode === "writer-release" || writerTail;
  if (savedWriter) {
    turns[0].status = "inProgress";
    await p.addInitScript((id) => sessionStorage.setItem(`codex-draft:${id}`, "Unsent reply"), main);
  }
  const calls = [],
    writes = [];
  const delayedLookup = [
    "scroll",
    "latest",
    "leave",
    "removed",
    "append",
    "input",
    "stale-account",
    "manual",
  ].includes(mode);
  const held = Promise.withResolvers();
  let peer,
    visited = false,
    away = false;
  try {
    await fixture([], ({ peer: socket, method, id, params }) => {
      peer = socket;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      calls.push({ method, params });
      if (method === "initialize")
        reply({
          userAgent: "codex/" + (mode === "legacy" ? "0.170.0" : "0.174.0"),
        });
      else if (method === "web/preferences/get" && mode.startsWith("deep"))
        reply({
          colorScheme: "light",
          palette: "github",
          sessionListWidth: 880,
          mobileFontSizes: { other: 24 },
          desktopFontSizes: { other: 24 },
        });
      else if (method === "thread/list")
        reply({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : records,
          nextCursor: null,
        });
      else if (method === "thread/resume" || method === "thread/read") {
        if (savedWriter && method === "thread/resume" && !visited) {
          socket.send(JSON.stringify({ id, error: { message: `thread ${main} already has an active writer` } }));
          return true;
        }
        const found = records.find((t) => t.id === params.threadId);
        const thread =
          mode === "legacy"
            ? { ...found, historyMode: "legacy", canAcceptDirectInput: false }
            : found;
        if (method === "thread/resume" && thread.id === other) away = true;
        const readState =
          visited && thread.id === main
            ? {
                revision: "r2",
                firstUnread: { type: "turn", turnId: `turn-${count}` },
              }
            : null;
        reply({
          thread: method === "thread/read" && params.includeTurns
            ? { ...thread, turns: thread.id === main ? turns.toReversed() : [] }
            : thread,
          readState,
          initialTurnsPage: {
            data: [
              thread.id === main
                ? turns[0]
                : {
                    ...turns[0],
                    id: "other",
                    items: [{ ...turns[0].items[0], id: "other-answer" }],
                  },
            ],
            nextCursor: thread.id === main ? "1" : null,
          },
        });
      } else if (command && method === "thread/items/read") {
        assert.deepEqual(params, { threadId: main, turnId: commandTurn.id, itemIds: ["report"] });
        if (mode === "command-retry" && calls.filter(c => c.method === method).length === 2)
          peer.send(JSON.stringify({ id, error: { code: -1, message: "Read failed" } }));
        else reply({ data: [{ turnId: params.turnId, item: { ...commandTurn.items[0], aggregatedOutput: output } }] });
      } else if (method === "thread/turns/list") {
        const start = Number(params.cursor || 0),
          all = params.threadId === main ? turns : [];
        const ordered = params.sortDirection === "asc" ? all.toReversed() : all;
        let data = ordered.slice(start, start + params.limit);
        if (mode === "removed" && away)
          data = data.filter((t) => t.id !== "turn-8");
        const send = () =>
          reply({
            data:
              params.itemsView === "notLoaded"
                ? data.map((t) => ({ ...t, items: [] }))
                : data,
            nextCursor:
              start + params.limit < all.length
                ? String(start + params.limit)
                : null,
          });
        if (
          visited &&
          delayedLookup &&
          params.threadId === main &&
          params.itemsView === "full" &&
          params.cursor === "8" &&
          params.limit === 8
        )
          held.resolve(send);
        else send();
      } else if (method === "thread/readState/update") {
        writes.push(params);
        reply({ readState: { revision: "r3", firstUnread: null } });
      } else return false;
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${main}#token=fixture`);
    const hist = p.locator("#history"),
      recent = p.locator(`[data-item-id="answer-${count - 7}"]`);
    await recent.waitFor({ state: "attached" });
    const tid =
      savedWriter || delayedLookup || ["old", "deep", "deep-latest", "legacy"].includes(mode)
        ? 8
        : 36;
    const anchor = p.locator(`[data-item-id="${command ? "report" : "answer-" + tid}"]`);
    if (command) {
      await anchor.locator("summary").click();
      await anchor.getByRole("button", { name: "Load saved output" }).click();
      await anchor.getByRole("button", { name: "Wrap lines" }).click();
      await anchor.locator(".command-output").evaluate(pre => pre.scrollTop = 800);
    }
    if (tid === 8) {
      for (let read = 0; !(await anchor.count()); read++) {
        assert(read < count, "Older must advance toward the target turn");
        if (mode === "old" && read === 0) {
          await p.evaluate(() => {
            const messages = document.getElementById("messages");
            const batches = window.prependedAnswerBatches = [];
            const observer = new MutationObserver(records => {
              for (const record of records) {
                const answers = Array.from(record.addedNodes, n => n.dataset.itemId).filter(Boolean);
                if (answers.length) batches.push(answers);
              }
              if (batches.length) observer.disconnect();
            });
            observer.observe(messages, { childList: true });
          });
        }
        await p.locator("#older").click();
        if (mode === "old" && read === 0) {
          await p.locator(`[data-item-id="answer-${count - 8}"]`).waitFor({ state: "attached" });
          const batches = await p.evaluate(() => window.prependedAnswerBatches);
          assert.deepEqual(batches, [Array.from({ length: 8 }, (_, i) => `answer-${count - 15 + i}`)]);
        }
        await settle(p);
      }
    }
    async function inset() {
      return anchor.evaluate(
        (n) =>
          n.getBoundingClientRect().top -
          document.getElementById("history").getBoundingClientRect().top,
      );
    }
    async function gap() {
      return hist.evaluate(
        (h) => h.scrollHeight - h.clientHeight - h.scrollTop,
      );
    }
    if (atTail) {
      if (mode === "command-focused-tail") await anchor.locator(".command-output").focus();
      await hist.evaluate(el => el.scrollTop = el.scrollHeight);
      await p.locator("#jump").waitFor({ state: "hidden" });
      const before = await gap();
      assert(before <= 1);
      if (mode === "command-focused-tail") {
        assert(await anchor.locator(".command-output").evaluate(pre => {
          const h = document.getElementById("history").getBoundingClientRect(), rect = pre.getBoundingClientRect();
          return document.activeElement === pre && rect.bottom > h.top && rect.bottom < (h.top + h.bottom) / 2;
        }), "The focused command should remain visible above the transcript midpoint");
      }
      const prior = peer;
      if (writerTail) {
        await p.locator("#reopen-session").waitFor();
        visited = true;
        turns[0].status = "completed";
        peer.send(JSON.stringify({ method: "web/session/writerReleased", params: { threadId: main } }));
        await p.locator("#reopen-session").waitFor({ state: "hidden" });
      } else {
        prior.close({ code: 1012, reason: "Restart fixture" });
        await p.waitForFunction(() => document.getElementById("connection").dataset.state !== "connected");
        await p.waitForFunction(() => document.getElementById("connection").dataset.state === "connected");
      }
      await p.waitForFunction(() => document.querySelector('[data-item-id="report"] .command-output')?.scrollTop === 800 &&
        !document.getElementById("messages").inert);
      await settle(p);
      assert.equal(peer === prior, writerTail);
      assert.equal(calls.filter(c => c.method === "thread/items/read").length, 2);
      assert.equal(await anchor.locator(".command-output").textContent(), output);
      assert.equal(await anchor.getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed"), "true");
      assert(await p.locator("#jump").isHidden());
      assert(Math.abs(await gap() - before) <= 1);
      return;
    }
    if (mode !== "tail") {
      await anchor.evaluate((n) => {
        const h = document.getElementById("history");
        const inset = n.matches("details") ? (h.clientHeight - n.offsetHeight) / 2 : 75;
        h.dispatchEvent(
          new WheelEvent("wheel", { deltaY: -200, bubbles: true }),
        );
        h.scrollTop +=
          n.getBoundingClientRect().top - h.getBoundingClientRect().top - inset;
      });
      await p.locator("#jump").waitFor();
      await settle(p);
    }
    if (mode.startsWith("deep")) {
      const latest = p.getByRole("button", { name: "Latest", exact: true });
      assert(
        await latest.evaluate((node) => {
          const b = node.getBoundingClientRect(),
            parent = node.closest(".composer-area").getBoundingClientRect();
          return (
            Math.abs(b.left + b.width / 2 - (parent.left + parent.width / 2)) <=
              1 && b.height === 44
          );
        }),
      );
    }
    const before = mode === "tail" ? 0 : await inset();
    if (savedWriter) {
      const saved = p.locator("#messages").getByText("In progress when history was saved", { exact: true });
      await saved.waitFor({ state: "attached" });
      const badge = p.locator("#thread-status .pill");
      assert.equal(await badge.innerText(), "Saved");
      assert.equal(await badge.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      assert(await p.locator("#turn-status").isHidden());
      assert(await p.locator("#stop").isHidden());
      const draft = p.locator("#message"), send = p.locator("#send");
      assert(await draft.isEditable());
      assert.equal(await draft.inputValue(), "Unsent reply");
      assert.match(await p.locator("#composer-status").textContent(), /You can draft/);
      await expect(draft).toHaveAccessibleDescription(/You can draft/);
      const retryWriter = p.getByRole("button", { name: "Retry write access", exact: true });
      await expect(retryWriter).toBeEnabled();
      await draft.fill("Revised while waiting");
      assert(await send.isDisabled());
      await draft.press("Control+Enter");
      assert.equal(await draft.inputValue(), "Revised while waiting");
      assert(await p.locator("#notice").isVisible());
      turns[0].status = "completed";
      visited = true;
      if (mode === "reopen") await retryWriter.click();
      await p.locator("#reopen-session").waitFor({ state: "hidden", timeout: 15_000 });
      await p.waitForFunction(({ key, y }) => {
        const h = document.getElementById("history"), item = h.querySelector(`[data-item-id="${key}"]`);
        return item && Math.abs(item.getBoundingClientRect().top - h.getBoundingClientRect().top - y) <= 2;
      }, { key: `answer-${tid}`, y: before });
      assert(await p.locator("#message").isEnabled());
      assert.equal(await draft.inputValue(), "Revised while waiting");
      assert(await send.isEnabled());
      assert(await p.locator("#notice").isHidden());
      assert(!calls.some(({ method }) => ["turn/start", "turn/steer", "thread/queue/add"].includes(method)));
      assert.equal(await saved.count(), 0);
      assert.deepEqual(writes, []);
      return;
    }
    if (mode === "reconnect") {
      const newReply = { id: "new-reconnect-reply", type: "agentMessage", text: "A reply below the reading position." };
      turns[0].items.push(newReply);
      peer.send(JSON.stringify({ method: "item/completed", params: { threadId: main, turnId: turns[0].id, item: newReply } }));
      await p.getByRole("button", { name: "Jump to latest, 1 new message from Codex below" }).waitFor();
      const oldPeer = peer;
      visited = true;
      oldPeer.close({ code: 1012, reason: "Restart fixture" });
      for (let i = 0; peer === oldPeer && i < 100; i++) await p.waitForTimeout(50);
      assert.notEqual(peer, oldPeer);
      await recent.waitFor({ state: "attached" });
      await settle(p);
      await p.waitForFunction(({ key, expected }) => {
        const h = document.getElementById("history"), row = h.querySelector(`[data-item-id="${key}"]`);
        return row && !h.querySelector("#messages").inert && !document.getElementById("jump").hidden &&
          Math.abs(row.getBoundingClientRect().top - h.getBoundingClientRect().top - expected) <= 2;
      }, { key: `answer-${tid}`, expected: before });
      assert.equal(await p.locator("#jump span").innerText(), "1 new message");
      assert.deepEqual(writes, []);
      return;
    }
    await p.locator("#switch-session").click();
    await p.locator("#navigator-search").fill("Other session");
    await p
      .locator("#navigator-list .navigator-option")
      .filter({ hasText: "Other session" })
      .first()
      .click();
    await p
      .locator('[data-item-id="other-answer"]')
      .waitFor({ state: "attached" });
    await settle(p);
    visited = true;
    if (mode === "account") {
      peer.send(
        JSON.stringify({
          method: "account/updated",
          params: { authMode: "chatgpt" },
        }),
      );
      await settle(p);
    }
    const start = calls.length;
    if (mode === "previous") {
      await p.locator("#switch-session").click();
      await p.locator("#navigator-previous").click();
    } else if (mode === "list") {
      await p.locator("#back").click();
      await p.locator(`.session-row[data-thread-id="${main}"]`).click();
    } else await p.goBack();
    await recent.waitFor({ state: "attached" });
    if (command) {
      if (mode === "command-retry") {
        await anchor.getByRole("button", { name: "Load saved output" }).click();
      }
      await p.waitForFunction(() => document.querySelector('[data-item-id="report"] .command-output')?.scrollTop === 800);
      assert.equal(await anchor.locator(".command-output").textContent(), output);
      assert.equal(await anchor.getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed"), "true");
      if (mode === "command") assert(Math.abs(await inset() - before) <= 2);
      assert.equal(calls.filter(c => c.method === "thread/items/read").length, mode === "command-retry" ? 3 : 2);
      return;
    }
    if (mode.startsWith("deep")) {
      for (let batch = 1; batch <= 2; batch++) {
        const more = p.getByRole("button", {
          name: "Continue to saved position",
        });
        await more.waitFor();
        assert.equal(
          calls
            .slice(start)
            .filter(
              ({ method, params }) =>
                method === "thread/turns/list" &&
                params.itemsView === "full" &&
                params.limit === 8,
            ).length,
          8 * batch,
        );
        assert(
          await more.evaluate((n) => {
            const b = n.getBoundingClientRect();
            return n.contains(
              document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
            );
          }),
        );
        const latest = p.getByRole("button", { name: "Latest", exact: true });
        assert.equal(
          await more.evaluate((n) => getComputedStyle(n).fontSize),
          "24px",
        );
        const [firstBox, lastBox] = await Promise.all([
          more.boundingBox(),
          latest.boundingBox(),
        ]);
        assert(firstBox.height >= 44 && lastBox.height >= 44);
        assert(
          firstBox.y + firstBox.height <= lastBox.y ||
            firstBox.x + firstBox.width <= lastBox.x,
        );
        for (const control of [more, latest]) {
          assert(
            await control.evaluate((node) =>
              [...node.childNodes]
                .filter(
                  (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim(),
                )
                .every((text) => {
                  const range = new Range();
                  range.selectNodeContents(text);
                  return [...range.getClientRects()]
                    .filter((b) => b.width > 2)
                    .every((b) =>
                      [b.left + 1, b.right - 1].every((x) =>
                        node.contains(
                          document.elementFromPoint(x, b.top + b.height / 2),
                        ),
                      ),
                    );
                }),
            ),
          );
        }
        if (batch === 1) {
          if (mode === "deep-latest") {
            await p.locator("#message").focus();
            for (
              let i = 0;
              i < 12 &&
              !(await latest.evaluate((n) => n === document.activeElement));
              i++
            )
              await p.keyboard.press("Shift+Tab");
            assert(
              await latest.evaluate((n) => n === document.activeElement),
              "Tab backwards from the composer to Latest",
            );
            await p.keyboard.press("Shift+Tab");
            assert(
              await more.evaluate((n) => n === document.activeElement),
              "Tab backwards from Latest to Continue",
            );
            await p.keyboard.press("Tab");
          } else {
            await p.locator("#messages button:visible").last().focus();
            for (
              let i = 0;
              i < 12 &&
              !(await more.evaluate((n) => n === document.activeElement));
              i++
            )
              await p.keyboard.press("Tab");
            assert(
              await more.evaluate((n) => n === document.activeElement),
              "Tab forward from the transcript to Continue",
            );
          }
        }
        assert(
          await latest.evaluate((n) => {
            const b = n.getBoundingClientRect();
            return n.contains(
              document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
            );
          }),
        );
        if (mode === "deep-latest") {
          const reads = calls.length;
          if (!phone) await p.keyboard.press("Enter");
          else await latest.tap();
          await settle(p);
          assert(await more.isHidden());
          await p.waitForFunction(() => {
            const h = document.getElementById("history");
            return h.scrollHeight - h.clientHeight - h.scrollTop <= 1;
          });
          assert.equal(
            calls
              .slice(reads)
              .filter(({ method, params }) =>
                method === "thread/turns/list" && params.threadId === main && params.itemsView === "full",
              ).length,
            0,
            "Latest cancels further reads for the saved reading position",
          );
          return;
        }
        if (!phone && batch === 1) await p.keyboard.press("Enter");
        else await (phone ? more.tap() : more.click());
      }
    }
    if (delayedLookup) {
      const send = await held.promise;
      assert.deepEqual(writes, []);
      if (mode === "manual") {
        await p.locator("#older").click();
        send();
        await p
          .locator('[data-item-id="answer-32"]')
          .waitFor({ state: "attached" });
        assert.equal(await anchor.count(), 0);
        assert.equal(
          calls
            .slice(start)
            .filter(
              ({ method, params }) =>
                method === "thread/turns/list" &&
                params.cursor === "8" &&
                params.itemsView === "full",
            ).length,
          1,
        );
        return;
      }
      if (mode === "scroll" || mode === "latest") {
        await hist.evaluate((h) => {
          h.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -200, bubbles: true }),
          );
          h.scrollTop = (h.scrollHeight - h.clientHeight) / 2;
        });
        await p.locator("#jump").waitFor();
        if (mode === "latest") await p.locator("#jump").click();
      } else if (mode === "stale-account") {
        peer.send(
          JSON.stringify({
            method: "account/updated",
            params: { authMode: "chatgpt" },
          }),
        );
      } else if (mode === "input") {
        await p.locator("#message").fill("Keep writing here");
      } else if (mode === "leave") {
        await p.locator("#back").click();
      } else if (mode === "append") {
        const turn = {
          ...turns[0],
          id: "new-live-turn",
          items: [{ ...turns[0].items[0], id: "new-live-answer" }],
        };
        peer.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: main, turn },
          }),
        );
        await p
          .locator('[data-item-id="new-live-answer"]')
          .waitFor({ state: "attached" });
      }
      await settle(p);
      const scroll = await hist.evaluate((h) => h.scrollTop);
      send();
      await settle(p);
      if (
        ["scroll", "latest", "leave", "input", "stale-account"].includes(mode)
      ) {
        assert.equal(await anchor.count(), 0);
        assert.equal(await p.locator('[data-turn-start="turn-32"]').count(), 0);
        if (mode === "scroll")
          assert.equal(await hist.evaluate((h) => h.scrollTop), scroll);
        if (mode === "latest") assert(Math.abs(await gap()) <= 1);
        if (mode === "leave")
          assert(!new URL(p.url()).searchParams.has("thread"));
        if (mode === "input") {
          assert.equal(
            await p.locator("#message").inputValue(),
            "Keep writing here",
          );
          assert.ok(
            await p
              .locator("#message")
              .evaluate((n) => n === document.activeElement),
          );
        }
        return;
      }
      if (mode === "removed") {
        await p.waitForFunction(() => {
          const h = document.getElementById("history");
          return h.scrollHeight - h.clientHeight - h.scrollTop <= 1;
        });
        assert.equal(await anchor.count(), 0);
        assert(await p.locator("#notice").isHidden());
        return;
      }
    }
    if (mode === "tail" || mode === "account") {
      await settle(p);
      assert(Math.abs(await gap()) <= 1);
    } else {
      await p.waitForFunction(
        ({ i, y }) => {
          const el = document.querySelector(`[data-item-id="answer-${i}"]`);
          return (
            el &&
            Math.abs(
              el.getBoundingClientRect().top -
                document.getElementById("history").getBoundingClientRect().top -
                y,
            ) <= 2
          );
        },
        { i: tid, y: before },
      );
      assert.deepEqual(writes, []);
      if (tid === 8) {
        const ids = await p
          .locator("#messages [data-turn-start]")
          .evaluateAll((nodes) => nodes.map((n) => n.dataset.turnStart));
        const at = ids.indexOf("turn-8");
        assert.deepEqual(ids.slice(at, at + 3), [
          "turn-8",
          "turn-9",
          "turn-10",
        ]);
        for (const i of [9, 10]) {
          const next = p.locator(`[data-item-id="answer-${i}"]`);
          await next.evaluate((n) => n.scrollIntoView({ block: "center" }));
          assert(
            await next.evaluate((n) => {
              const h = document
                  .getElementById("history")
                  .getBoundingClientRect(),
                b = n.getBoundingClientRect();
              return b.top < h.bottom && b.bottom > h.top;
            }),
          );
        }
        assert.equal(await p.locator(".history-gap").count(), 0);
      }
    }
    if (tid !== 8)
      assert.equal(
        calls
          .slice(start)
          .filter(
            (c) =>
              c.method === "thread/turns/list" &&
              c.params.limit === 32 &&
              c.params.itemsView === "notLoaded",
          ).length,
        0,
      );
  } finally {
    await p.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true])
      for (const scenario of [
        "back",
        "previous",
        "command",
        "command-retry",
        "command-tail",
        "command-focused-tail",
        "writer-command-tail",
        "list",
        "reconnect",
        "reopen",
        "writer-release",
        "old",
        "deep",
        "deep-latest",
        "legacy",
        "stale-account",
        "manual",
        "tail",
        "account",
        "scroll",
        "latest",
        "leave",
        "removed",
        "append",
        "input",
      ])
        await verify(b, mobile, scenario);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

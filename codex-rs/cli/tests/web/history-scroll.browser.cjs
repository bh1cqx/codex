const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const otherThread = "00000000-0000-4000-8000-000000000002";
const turnId = "current";
const command = (id, status) => ({
  id,
  type: "commandExecution",
  command: "wc -l sample.txt",
  status,
  aggregatedOutput: "Checking the sample.",
});
const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAABgCAIAAADU7mYnAAAAZElEQVR4nO3OQQ0AIAwAselECzIQjAuOR5MK6Kx9vjL5QEhISKgeCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkJBQPRASEhKqB0JCQkL1QEhISKgeCAkJCdUDISEhoXogJCT02AVwmnV46CaG5gAAAABJRU5ErkJggg==";

async function settle(page) {
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
      ),
  );
}
async function expectBottom(page, stage) {
  await settle(page);
  const [automatic, manual] = await page.evaluate(() => {
    const history = document.getElementById("history");
    const geometry = () => {
      const tail = document
        .getElementById("messages")
        .getBoundingClientRect().bottom;
      const composer = document.querySelector(".composer-area");
      const status = document.getElementById("turn-status");
      return {
        top: history.scrollTop,
        gap:
          (status.hidden ? composer : status).getBoundingClientRect().top -
          tail,
      };
    };
    const before = geometry();
    history.scrollTop = history.scrollHeight;
    return [before, geometry()];
  });
  assert(
    manual.gap > 0,
    `${stage}: manual bottom leaves space before the composer`,
  );
  assert(
    Math.abs(automatic.top - manual.top) <= 1 &&
      Math.abs(automatic.gap - manual.gap) <= 1,
    `${stage}: automatic gap ${automatic.gap}px, manual gap ${manual.gap}px, scroll difference ${manual.top - automatic.top}px`,
  );
}
async function checkDraftReplacement(page, stream) {
  const draft = page.locator("#message");
  const history = page.locator("#history");
  const latest = page.locator("#jump");
  const replace = async (text) => {
    await draft.press("ControlOrMeta+a");
    await page.keyboard.insertText(text);
    assert.equal(await draft.inputValue(), text);
    await settle(page);
  };
  const checkTail = async () => {
    const gap = await history.evaluate(
      (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
    );
    assert(
      Math.abs(gap) <= 1,
      `Replacing a draft left ${gap}px below the viewport`,
    );
    assert(await latest.isHidden());
  };
  const original = "First line.\nSecond line.";
  const revised = "Revised first line.\nRevised second line.";
  await replace(original);
  await replace(revised);
  await checkTail();
  await draft.press("ControlOrMeta+z");
  await settle(page);
  assert.equal(await draft.inputValue(), original);
  await checkTail();
  await draft.press("ControlOrMeta+Shift+z");
  await settle(page);
  assert.equal(await draft.inputValue(), revised);
  await checkTail();
  await stream("Still following after replacing the draft.");
  await checkTail();
  await draft.fill("");
  await settle(page);
  await checkTail();
}
async function checkEmptyFollow(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 620 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    let socket;
    await fixture([threadId], ({ method, peer }) => {
      if (method === "thread/resume") socket = peer;
      return false;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const history = page.locator("#history");
    await page
      .locator("#conversation-empty")
      .getByText("No messages yet.")
      .waitFor();
    // Expanding the goal can leave less height than the empty message's padding.
    await history.evaluate((h) => {
      h.style.maxHeight = "64px";
    });
    await settle(page);
    await history.evaluate((h) => {
      h.scrollTop = h.scrollHeight - h.clientHeight - 20;
    });
    await settle(page);
    assert(
      await page.locator("#jump").isHidden(),
      "Empty history has no latest message",
    );
    const turn = { id: turnId, status: "inProgress", items: [] };
    const notify = (method, params) =>
      socket.send(JSON.stringify({ method, params: { threadId, ...params } }));
    notify("turn/started", { turn });
    notify("item/completed", {
      turnId,
      item: {
        id: "first-reply",
        type: "agentMessage",
        text: "New inventory entry.\n\n".repeat(20),
      },
    });
    await page.locator('[data-item-id="first-reply"]').waitFor();
    await expectBottom(page, "first real reply after opening an empty goal");
    assert(await page.locator("#jump").isHidden());
  } finally {
    await page.close();
  }
}
async function checkMobileFollow(page, stream, chromium) {
  const history = page.locator("#history");
  const latest = page.locator("#jump");
  const gap = () =>
    history.evaluate((h) => h.scrollHeight - h.clientHeight - h.scrollTop);
  async function follows(label) {
    await settle(page);
    const distance = await gap();
    assert(
      Math.abs(distance) <= 1,
      `${label}: ${distance}px left below the viewport`,
    );
    assert(await latest.isHidden(), `${label}: Latest appeared`);
  }
  async function pulseComposer() {
    await history.evaluate((h) => {
      const footer = document.querySelector(".composer-area");
      const previous = h.scrollTop;
      footer.style.height = `${footer.getBoundingClientRect().height - 3}px`;
      const clamped = h.scrollTop;
      footer.style.removeProperty("height");
      if (previous - clamped !== 3)
        throw new Error("Expected a 3px native geometry clamp");
    });
  }
  async function staysReading(label) {
    await latest.waitFor();
    await settle(page);
    const pos = await history.evaluate((h) => h.scrollTop);
    await stream(label);
    await settle(page);
    assert(Math.abs((await history.evaluate((h) => h.scrollTop)) - pos) <= 1);
    assert(await latest.isVisible());
    await latest.tap();
    await follows(`Latest after ${label}`);
  }

  const size = page.viewportSize();
  // Sample rendered frames as well as the settled state to catch a single-frame Latest flash.
  const visibleFrames = await latest.evaluateHandle((button) => {
    let count = 0;
    let frame;
    const sample = () => {
      if (!button.hidden) count++;
      frame = requestAnimationFrame(sample);
    };
    sample();
    return () => {
      cancelAnimationFrame(frame);
      return count;
    };
  });
  for (const change of [3, 48]) {
    await page.setViewportSize({
      width: size.width,
      height: size.height + change,
    });
    await history.evaluate((h) => h.scrollTop);
    await page.setViewportSize(size);
    await follows(`mobile viewport changed by ${change}px and back`);
  }
  await pulseComposer();
  await follows("composer changed twice");
  await stream("Live update after the composer changed.");
  await follows("next update");
  assert.equal(await visibleFrames.evaluate((stop) => stop()), 0);
  await visibleFrames.dispose();
  if (chromium) {
    const { x, y } = await history
      .getByText("Review section 25 for expected behavior.", { exact: true })
      .evaluate((text) => {
        const rect = text.getBoundingClientRect();
        const x = Math.floor(rect.left + rect.width / 2);
        const y = Math.floor(rect.top + rect.height / 2);
        if (!text.contains(document.elementFromPoint(x, y)))
          throw new Error("Expected visible transcript text for the touch gesture");
        return { x, y };
      });
    const input = await page.context().newCDPSession(page);
    const touch = (type, dy = 0) =>
      input.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy }],
      });
    try {
      await touch("touchStart");
      await pulseComposer();
      await touch("touchEnd");
      await stream("Live update after stationary touch.");
      await follows("stationary finger");
      await touch("touchStart");
      for (const dy of [12, 24, 36, 48]) {
        await touch("touchMove", dy);
        await settle(page);
      }
      await touch("touchEnd");
      await staysReading("reading after a swipe");
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -4);
      await staysReading("reading four pixels above the bottom");
      const output = history.locator(".command-output").last();
      const overflowStyle = await page.addStyleTag({
        content: ".command-output { max-height: 2em !important; }",
      });
      const outputBox = await output.boundingBox();
      await output.evaluate((node) => (node.scrollTop = 40));
      await page.mouse.move(outputBox.x + 12, outputBox.y + 12);
      await page.mouse.wheel(0, -10);
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("#history .command-output")).some(
          (node) => node.scrollTop === 30,
        ),
      );
      await pulseComposer();
      await follows("scrolling inside command output");
      await overflowStyle.evaluate((style) => style.remove());
      await follows("restoring command output height");
    } finally {
      await input.detach();
    }
  }
  await history.focus();
  await page.keyboard.press("Home");
  await page.waitForFunction(
    () => document.getElementById("history").scrollTop === 0,
  );
  await staysReading("reading after keyboard navigation");
}
async function verify(browser, width) {
  const phone = width === 390;
  const context = await browser.newContext({
    viewport: { width, height: phone ? 844 : 820 },
    hasTouch: phone,
    isMobile: phone,
    deviceScaleFactor: phone ? 3 : 1,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  try {
    let connection,
      prepend,
      queue = [];
    const items = Array.from({ length: 26 }, (_, n) => ({
      id: `prior-${n}`,
      type: "agentMessage",
      phase: "commentary",
      text: `Review section ${n} for expected behavior.`,
    }));
    const active = command("call", "inProgress");
    items.push(command("earlier-call", "completed"), active);
    await fixture([threadId, otherThread], ({ peer, id, method, params }) => {
      connection = peer;
      let result;
      if (method === "thread/resume")
        result = {
          thread: {
            id: params.threadId,
            name: "Reading fixture",
            status: { type: "active" },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [
              {
                id: turnId,
                status: "inProgress",
                startedAt: Math.floor(Date.now() / 1000) - 200,
                items,
              },
            ],
            nextCursor: params.threadId === threadId ? "previous" : null,
          },
        };
      else if (method === "thread/turns/list" && params.cursor === "previous") {
        prepend = () =>
          peer.send(
            JSON.stringify({
              id,
              result: {
                data: [
                  {
                    id: "older-turn",
                    status: "completed",
                    items: [
                      {
                        id: "earlier-text",
                        type: "agentMessage",
                        phase: "final_answer",
                        text: "Earlier section of the report.",
                      },
                    ],
                  },
                ],
                nextCursor: null,
              },
            }),
          );
        return true;
      } else if (method === "thread/queue/list")
        result = { data: queue, nextCursor: null };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.addInitScript((source) => {
      const property = Object.getOwnPropertyDescriptor(
        HTMLImageElement.prototype,
        "src",
      );
      Object.defineProperty(HTMLImageElement.prototype, "src", {
        ...property,
        set(value) {
          if (value === source)
            window.finishImage = () => property.set.call(this, value);
          else property.set.call(this, value);
        },
      });
    }, image);
    const notify = (method, params = {}) =>
      connection.send(
        JSON.stringify({ method, params: { threadId, turnId, ...params } }),
      );
    const history = page.locator("#history"),
      call = page.locator('[data-item-id="call"]'),
      old = page.locator('[data-item-id="earlier-call"]');
    const latest = page.locator("#jump"),
      queued = page.locator("#queued");
    const scroll = () => history.evaluate((n) => n.scrollTop);
    const stream = async (mark) => {
      notify("item/commandExecution/outputDelta", {
        itemId: "call",
        delta: "\n" + mark,
      });
      await call.locator(".command-output").filter({ hasText: mark }).waitFor();
    };
    await page.addInitScript(() => {
      const initial = [];
      window.initialTranscriptBatches = initial;
      document.addEventListener("DOMContentLoaded", () => {
        const observer = new MutationObserver(records => {
          for (const record of records) {
            if (record.addedNodes.length)
              initial.push(Array.from(record.addedNodes, node => node.dataset.itemId));
          }
          if (initial.length) observer.disconnect();
        });
        observer.observe(document.getElementById("messages"), { childList: true });
      });
    });
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await call.locator(".command-output").waitFor();
    const batches = await page.evaluate(() => window.initialTranscriptBatches);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].filter(id => id?.startsWith("prior-")),
      items.slice(0, 26).map(item => item.id));
    await page.getByText("Working", { exact: true }).last().waitFor();
    await expectBottom(page, "active group opened");
    await stream("Read the first section.");
    await expectBottom(page, "streamed output");
    if (phone)
      await checkMobileFollow(
        page,
        stream,
        browser.browserType().name() === "chromium",
      );
    queue = [
      {
        id: "queued",
        clientUserMessageId: "queued-message",
        input: [{ type: "text", text: "Review another section." }],
      },
    ];
    notify("thread/queue/changed");
    await queued.waitFor();
    await expectBottom(page, "queue arrived");
    const toggle = (locator) => (phone ? locator.tap() : locator.click());
    await toggle(queued.locator("summary"));
    await queued.locator("li").waitFor();
    await expectBottom(page, "expanded queue");
    await page.setViewportSize({ width, height: phone ? 720 : 700 });
    await expectBottom(page, "resized viewport");
    await toggle(queued.locator("summary"));
    await expectBottom(page, "collapsed queue");
    for (const distance of [24, 160]) {
      const box = await history.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const atBottom = await scroll();
      if (phone && browser.browserType().name() === "webkit") {
        // Mobile WebKit's Playwright input API supports taps but has no wheel or swipe.
        await history.evaluate((el, delta) => el.scrollBy(0, -delta), distance);
      } else {
        await page.mouse.wheel(0, -distance);
      }
      await page.waitForFunction(
        ({ atBottom, distance }) =>
          Math.abs(
            document.getElementById("history").scrollTop - atBottom + distance,
          ) <= 1,
        { atBottom, distance },
      );
      await settle(page);
      const reading = await scroll();
      if (distance === 160) {
        const draft = page.locator("#message");
        await draft.fill("First line.\nSecond line.");
        await draft.press("ControlOrMeta+a");
        await page.keyboard.insertText("Revised first line.\nRevised second line.");
      }
      await stream(`New output while reading ${distance}.`);
      await settle(page);
      const afterStream = await scroll();
      assert(
        Math.abs(afterStream - reading) <= 1,
        `Streaming moved a reader ${distance}px from the bottom from ${reading}px to ${afterStream}px`,
      );
      if (distance === 160) {
        const header = await old.locator(":scope > summary").boundingBox();
        const point = { x: header.x + 12, y: header.y + header.height / 2 };
        assert(
          await page.evaluate(
            ({ x, y }) =>
              document.elementFromPoint(x, y)?.closest("summary")?.parentElement
                .dataset.itemId === "earlier-call",
            point,
          ),
          "Earlier tool is visible at the reader’s current position",
        );
        if (phone) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
        await old.locator(".command-output").waitFor();
        await settle(page);
        assert(
          Math.abs((await scroll()) - reading) <= 1,
          "Opening earlier output preserves the reader’s position",
        );
        assert(await latest.isVisible());
        const anchor = page.locator('[data-item-id="prior-25"]');
        const before = (await anchor.boundingBox()).y;
        prepend();
        await page
          .locator('[data-item-id="earlier-text"]')
          .waitFor({ state: "attached" });
        await settle(page);
        const after = (await anchor.boundingBox()).y;
        assert(
          Math.abs(after - before) <= 1,
          `Prepending an older page moved the anchor from ${before}px to ${after}px`,
        );
        assert.equal(await latest.innerText(), "Latest");
        for (const delta of ["One", " ordinary", " update"]) {
          notify("item/agentMessage/delta", { itemId: "live-reply", delta });
          await latest.getByText("1 new message", { exact: true }).waitFor();
        }
        notify("item/completed", {
          item: { id: "live-reply", type: "agentMessage", phase: "commentary", text: "One ordinary update" },
        });
        notify("item/completed", {
          item: { id: "final-reply", type: "agentMessage", phase: "final_answer", text: "The review is ready." },
        });
        await latest.getByText("2 new messages", { exact: true }).waitFor();
        assert.equal(await latest.getAttribute("aria-label"), "Jump to latest, 2 new messages from Codex below");
        const later = page.locator('[data-item-id="final-reply"]');
        await later.evaluate(row => {
          const rect = row.getBoundingClientRect.bind(row);
          row.getBoundingClientRect = () => {
            window.laterReads++;
            return rect();
          };
        });
        await settle(page);
        await page.evaluate(() => { window.laterReads = 0; });
        notify("item/agentMessage/delta", { itemId: "continued-reply", delta: "More details." });
        await latest.getByText("3 new messages", { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.laterReads), 0);
        assert(Math.abs((await anchor.boundingBox()).y - after) <= 1);
        for (const itemId of ["late-text", "early-text"])
          notify("item/started", { item: { id: itemId, type: "agentMessage", phase: "commentary", text: "" } });
        for (const itemId of ["early-text", "late-text"])
          notify("item/agentMessage/delta", { itemId, delta: itemId });
        await latest.getByText("5 new messages", { exact: true }).waitFor();
        await page.locator('[data-item-id="late-text"]').evaluate((row) => {
          const history = document.getElementById("history");
          history.scrollTop += row.getBoundingClientRect().bottom - history.getBoundingClientRect().bottom + 2;
        });
        await latest.getByText("1 new message", { exact: true }).waitFor();
      }
      await toggle(latest);
      await expectBottom(page, "Latest resumes following");
      assert(!(await latest.isVisible()));
      assert.equal(await latest.textContent().then(text => text.trim()), "Latest");
    }
    await checkDraftReplacement(page, stream);
    notify("item/started", {
      item: {
        id: "photo",
        type: "userMessage",
        content: [
          { type: "text", text: "Check this sample." },
          { type: "image", url: image },
        ],
      },
    });
    const img = page.locator('[data-item-id="photo"] img');
    await img.waitFor({ state: "attached" });
    await expectBottom(page, "attached message");
    await page.evaluate(() => {
      window.finishImage();
    });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-item-id="photo"] img').naturalHeight ===
        96,
    );
    await expectBottom(page, "late image decode");
    notify("item/completed", {
      item: { ...active, status: "completed", exitCode: 0 },
    });
    await page.waitForFunction(
      () => !document.querySelector('[data-item-id="call"]').open,
    );
    await expectBottom(page, "completed tool folded");
    notify("turn/completed", {
      turn: { id: turnId, status: "completed", items: [] },
    });
    notify("thread/status/changed", { status: { type: "idle" } });
    await page.locator("#turn-status").waitFor({ state: "hidden" });
    await expectBottom(page, "working status removed");
    await history.evaluate((el) => el.scrollBy(0, -180));
    await latest.waitFor();
    await toggle(page.getByRole("button", { name: "Sessions", exact: true }));
    await toggle(page.locator(`.session-row[data-thread-id="${otherThread}"]`));
    await call.locator(".command-output").waitFor();
    await page.waitForFunction(
      () => !document.getElementById("turn-status").hidden,
    );
    await expectBottom(page, "switching from a scrolled-back session");
    assert(!(await latest.isVisible()));
  } finally {
    await context.close();
  }
}
async function verifyAnswerNavigation(browser) {
  const page = await browser.newPage({ viewport: { width: 1050, height: 760 } });
  const reply = (id, phase) => ({ id, type: "agentMessage", phase, text: (id + " answer. ").repeat(80) });
  const turns = [
    { id: "recent", status: "completed", items: [
      reply("partial", "partial_answer"), reply("note", "commentary"), reply("final", "final_answer"),
    ] },
    { id: "earlier", status: "completed", items: [reply("legacy")] },
  ];
  try {
    await fixture([threadId], ({ method, id, peer }) => {
      if (method !== "thread/resume" && method !== "thread/read") return false;
      const thread = { id: threadId, name: "Sample", cwd: "/sample", historyMode: "paginated",
        status: { type: "idle" }, canAcceptDirectInput: true };
      peer.send(JSON.stringify({ id, result: { thread, initialTurnsPage: { data: turns, nextCursor: null } } }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + threadId + "#token=test");
    const history = page.locator("#history");
    await history.locator('[data-item-id="final"]').waitFor();
    const copy = history.locator('[data-item-id="final"] .message-copy');
    const iconVisible = () => copy.locator(".icon").evaluate(icon =>
      icon.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    await page.mouse.move(0, 0);
    const hoverActions = await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine)").matches);
    assert.equal(await iconVisible(), !hoverActions);
    const actionSize = () => copy.evaluate(n => [n.offsetWidth, n.offsetHeight]);
    const originalSize = await actionSize();
    assert(originalSize.every(size => size > 0));
    await copy.hover();
    assert(await iconVisible());
    assert.deepEqual(await actionSize(), originalSize);
    await copy.focus();
    await page.mouse.move(0, 0);
    assert(await iconVisible());
    assert.deepEqual(await actionSize(), originalSize);
    await history.focus();
    assert.equal(await iconVisible(), !hoverActions);
    for (const [key, id] of [["k", "final"], ["k", "partial"], ["k", "legacy"], ["j", "partial"]]) {
      await page.keyboard.press("Alt+" + key);
      await history.locator(`.message[data-item-id="${id}"]:focus`).waitFor();
    }
    await history.evaluate(h => {
      const answer = h.querySelector('[data-item-id="partial"]');
      h.focus({ preventScroll: true });
      h.scrollTop += answer.getBoundingClientRect().top - h.getBoundingClientRect().top + 36;
    });
    await page.keyboard.press("Alt+k");
    await history.locator('.message[data-item-id="partial"]:focus').waitFor();
    const menu = page.locator("#thread-actions");
    await menu.click();
    await page.getByRole("menuitem", { name: "Next answer", exact: true }).click();
    await history.locator('.message[data-item-id="final"]:focus').waitFor();
    const filter = page.getByRole("menuitemcheckbox", { name: "Answers only" });
    const full = page.getByRole("button", { name: "Show full history" });
    await menu.click();
    assert.equal(await filter.getAttribute("aria-checked"), "false");
    await filter.click();
    await full.waitFor();
    assert.equal(await history.locator('[data-item-id="note"]').count(), 0);
    assert.equal(await history.locator("[data-answer]").count(), 3);
    await menu.click();
    assert.equal(await filter.getAttribute("aria-checked"), "true");
    await filter.press("Escape");
    await history.focus();
    await page.keyboard.press("Alt+a");
    await history.locator('[data-item-id="note"]').waitFor();
    assert(await full.isHidden());
    await page.locator("#message").focus();
    await page.keyboard.press("Alt+a");
    assert(await full.isHidden());
    await page.keyboard.press("Alt+k");
    assert(await page.locator("#message").evaluate(node => node === document.activeElement));
  } finally {
    await page.close();
  }
}

async function backgroundHistory(browser) {
  const page = await browser.newPage();
  const id = "00000000-0000-4000-8000-000000000073", pages = [];
  let peer;
  try {
    await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
    await fixture([id], request => {
      peer = request.peer;
      const send = result => peer.send(JSON.stringify({ id: request.id, result }));
      if (request.method === "thread/resume") send({
        thread: { id, name: "Background session", cwd: "/sample", historyMode: "paginated",
          status: { type: "active" }, canAcceptDirectInput: true },
        initialTurnsPage: { data: [{ id: "live", status: "inProgress",
          items: [{ id: "answer", type: "agentMessage", text: "Live reply." }] }], nextCursor: "prior" },
      });
      else if (request.method === "thread/turns/list" && request.params.cursor === "prior") {
        pages.push(request.params.limit);
        send({ data: [{ id: "earlier", status: "completed",
          items: [{ id: "old", type: "agentMessage", text: "Earlier reply." }] }], nextCursor: null });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?view=session&thread=" + id + "#token=test");
    await page.locator('[data-item-id="answer"]').waitFor({ state: "attached" });
    assert.deepEqual(pages, []);
    peer.send(JSON.stringify({ method: "item/agentMessage/delta",
      params: { threadId: id, turnId: "live", itemId: "answer", delta: " New text." } }));
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.getByText("Earlier reply.", { exact: true }).waitFor();
    await page.getByText("Live reply. New text.", { exact: true }).waitFor();
    assert.deepEqual(pages, [7]);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const browser = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      await backgroundHistory(browser);
      await checkEmptyFollow(browser);
      await verifyAnswerNavigation(browser);
      for (const width of [390, 1280]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { verify };

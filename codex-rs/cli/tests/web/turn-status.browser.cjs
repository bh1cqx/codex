const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { renderedContrast } = require("./theme-contrast.browser.cjs");

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const time = new Date("2026-04-12T12:00:00Z");
const startedAt = time.getTime() / 1000 - 130;
const active = (activeFlags = []) => ({ type: "active", activeFlags });
const idle = { type: "idle" };
async function indicator(chip, pulse) {
  await chip.waitFor();
  await chip
    .page()
    .evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  return chip.evaluate(async (el, pulse) => {
    const style = getComputedStyle(el);
    const dot = () => getComputedStyle(el, "::before");
    if (style.animationName !== "none")
      throw Error("The Working label itself animates");
    if ((dot().animationName !== "none") !== pulse)
      throw Error(`Unexpected dot animation for ${el.textContent}`);
    if (
      el.textContent.trim() === "Working" &&
      (dot().content === "none" ||
        dot().display === "none" ||
        !parseFloat(dot().width))
    )
      throw Error("The Working dot must remain visible");
    if (pulse) {
      const animation = el.getAnimations({ subtree: true })[0];
      const { duration, iterations } = animation.effect.getTiming();
      if (duration < 1500 || iterations !== Infinity)
        throw Error("The Working dot must pulse slowly and continuously");
      animation.pause();
      const frames = [];
      for (const phase of [0, 0.25, 0.5]) {
        animation.currentTime = phase * duration;
        await new Promise(requestAnimationFrame);
        const text = new Range();
        text.selectNodeContents(el);
        frames.push({
          label: [
            style.color,
            style.opacity,
            style.transform,
            style.backgroundColor,
            el.getBoundingClientRect().toJSON(),
            text.getBoundingClientRect().toJSON(),
          ],
          halo: `${dot().boxShadow} ${dot().opacity} ${dot().transform}`,
        });
      }
      animation.play();
      if (new Set(frames.map(({ label }) => JSON.stringify(label))).size !== 1)
        throw Error("The pulse moved the label or changed its ink");
      if (new Set(frames.map(({ halo }) => halo)).size !== frames.length)
        throw Error("The Working dot must pass through an intermediate halo");
    }
    return [style.color, style.backgroundColor];
  }, pulse);
}
async function run(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1320, height: 820 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "no-preference",
  });
  try {
    const p = await ctx.newPage();
    let socket;
    const routing = [];
    const rows = [first, second].map((id, n) => ({
      id,
      name: `Status fixture ${n + 1}`,
      cwd: "/workspace/sample",
      status: n ? idle : active(),
      canAcceptDirectInput: true,
      historyMode: "paginated",
    }));
    const turn = {
      id: "first-turn",
      status: "inProgress",
      startedAt,
      items: [{ id: "message", type: "agentMessage", text: "Existing text" }],
    };
    const histories = new Map([
      [first, [turn]],
      [second, []],
    ]);
    await fixture([first, second], ({ peer, id, method, params }) => {
      socket = peer;
      if (["thread/resume", "thread/unsubscribe", "turn/start", "turn/steer", "turn/interrupt", "thread/queue/add"].includes(method))
        routing.push(method);
      const thread = rows.find((r) => r.id === params?.threadId);
      let result;
      if (method === "thread/list")
        result = {
          data: params.sectionId || params.sourceKinds?.length ? [] :
            rows.filter(r => !params.searchTerm || r.name.toLowerCase().includes(params.searchTerm.toLowerCase())),
          nextCursor: null,
        };
      else if (method === "thread/resume")
        result = {
          thread,
          initialTurnsPage: {
            data: histories.get(thread.id),
            nextCursor: null,
          },
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(p);
    const send = (method, params, id) =>
      socket.send(JSON.stringify({ method, params, id }));
    const status = (threadId, value) => {
      rows.find((r) => r.id === threadId).status = value;
      send("thread/status/changed", { threadId, status: value });
    };
    const expectLabel = (text) =>
      p.waitForFunction((label) => {
        const node = document.getElementById("turn-state-label");
        return node.textContent === label && node.checkVisibility();
      }, text);
    async function select(id) {
      if (mobile) await p.locator("#back").click();
      await p.locator(`.session-row[data-thread-id="${id}"]`).click();
    }
    await p.addInitScript(now => { Date.now = () => now; }, time.getTime());
    await p.goto(`${origin}/#token=test`);
    const row = p.locator(`.session-row[data-thread-id="${first}"]`),
      badge = row.locator(".pill"),
      header = p.locator("#thread-status .pill"),
      label = p.locator("#turn-state-label");
    const catalogColors = await indicator(badge, true);
    const face = row.locator("..");
    await face.evaluate(el => { el.style.translate = "0 150vh"; });
    assert.deepEqual(await indicator(badge, false), catalogColors);
    await face.evaluate(el => el.style.removeProperty("translate"));
    assert.deepEqual(await indicator(badge, true), catalogColors);
    await p.locator('#filters [data-filter="working"]').evaluate((el) => {
      if (el.getAnimations({ subtree: true }).length)
        throw Error("The Working filter must stay still");
    });
    if (!mobile)
      assert.equal(
        await p
          .locator('#session-activity [data-scope="working"]')
          .evaluate((el) => el.getAnimations({ subtree: true }).length),
        0,
      );
    const idleBadge = p.locator(`.session-row[data-thread-id="${second}"] .pill`);
    const idleColors = await indicator(idleBadge, false);
    assert.notEqual(idleColors[1], "rgba(0, 0, 0, 0)");
    assert.notDeepEqual(idleColors, catalogColors);
    await p.emulateMedia({ reducedMotion: "reduce" });
    assert.deepEqual(await indicator(badge, false), catalogColors);
    await p.emulateMedia({ forcedColors: "active" });
    if (await p.evaluate(() => matchMedia("(forced-colors: active)").matches)) {
      const [working, ready] = await renderedContrast(p, [
        '.session-row .pill[data-status="working"]',
        '.session-row .pill[data-status="idle"]',
      ], "forced colors");
      assert.deepEqual(working.fg, ready.bg);
      assert.deepEqual(working.bg, ready.fg);
      assert(working.ratio >= 4.5);
      assert.equal(await idleBadge.evaluate(el => getComputedStyle(el).outlineStyle), "solid");
    }
    await p.emulateMedia({ forcedColors: "none" });
    await row.click();
    const bar = p.locator("#turn-status"),
      elapsed = p.locator("#turn-elapsed");
    await expectLabel("Working");
    const headerColors = await indicator(header, false);
    assert.deepEqual(headerColors, catalogColors);
    if (mobile)
      assert(
        await header.evaluate((el) => {
          const range = new Range();
          range.selectNodeContents(el);
          const text = range.getBoundingClientRect(),
            box = el.getBoundingClientRect();
          return (
            text.right <= box.right + 1 &&
            box.height <= parseFloat(getComputedStyle(el).lineHeight) + 4
          );
        }),
        "The 320px conversation header fits the dot and Working on one line",
      );
    assert.deepEqual(await indicator(label, false), headerColors);
    await p.emulateMedia({ reducedMotion: "no-preference" });
    assert.deepEqual(await indicator(header, true), headerColors);
    assert.deepEqual(await indicator(label, true), headerColors);
    const waiting = "Waiting for a response";
    const buffering = (threadId, turnId, showBufferingUi) =>
      send("model/safetyBuffering/updated", {
        threadId, turnId, showBufferingUi,
        reasons: ["private-fixture-reason"], fasterModel: "private-fixture-model",
      });
    const messages = p.locator("#messages");
    const originalText = await messages.innerText();
    const composer = p.locator("#message");
    await composer.fill("Unsent status fixture");
    buffering(first, turn.id, true);
    await expectLabel(waiting);
    await expect(header).toHaveText(waiting);
    if (!mobile) await expect(badge).toHaveText(waiting);
    const stableHeader = await header.elementHandle();
    const attached = routing.length;
    const hit = control => mobile ? control.tap() : control.click();
    await hit(p.locator("#thread-actions"));
    await hit(p.getByRole("menuitem", { name: "Working sessions", exact: true }));
    const finder = p.locator("#navigator[open]");
    const finderQuery = finder.getByRole("combobox");
    const found = finder.locator(`#navigator-session-${first}`);
    await expect(found.locator(".pill")).toHaveText(waiting);
    await finderQuery.fill("response");
    await expect(found).toBeVisible();
    buffering(first, turn.id, false);
    await expect(found).toHaveCount(0);
    await expect(finderQuery).toBeFocused();
    await expect(finderQuery).toHaveValue("response");
    buffering(first, turn.id, true);
    await expect(found.locator(".pill")).toHaveText(waiting);
    await finderQuery.fill("working");
    await expect(found).toBeVisible();
    await finderQuery.press("Escape");
    await expect(finder).toBeHidden();
    await expect(p.locator("#thread-actions")).toBeFocused();
    assert.equal(routing.length, attached);
    assert(await header.evaluate((el, previous) => el === previous, stableHeader));
    await stableHeader.dispose();
    if (mobile) {
      assert(await header.evaluate(el => {
        const range = new Range();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect(), b = el.getBoundingClientRect();
        const actions = document.getElementById("thread-actions"), a = actions.getBoundingClientRect();
        return text.left >= b.left - 1 && text.right <= b.right + 1 &&
          text.top >= b.top - 1 && text.bottom <= b.bottom + 1 &&
          el.closest(".conversation-nav").getBoundingClientRect().height <= a.height + 1 &&
          a.right <= innerWidth && actions.contains(document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2));
      }), "The full wait label and session actions fit in one navigation row on a small screen");
    } else {
      await row.press("p");
      const preview = p.locator("#catalog-preview");
      const previewStatus = preview.locator("#catalog-preview-runtime .pill");
      await expect(previewStatus).toHaveText(waiting);
      buffering(first, turn.id, false);
      await expect(previewStatus).toHaveText("Working");
      buffering(first, turn.id, true);
      await expect(previewStatus).toHaveText(waiting);
      await p.keyboard.press("Escape");
      await expect(preview).toBeHidden();
      const search = p.locator("#query");
      await search.fill("response");
      await expect(badge.locator("mark")).toHaveText("response");
      buffering(first, turn.id, false);
      await expect(row).toHaveCount(0);
      await expect(search).toBeFocused();
      buffering(first, turn.id, true);
      await expect(badge.locator("mark")).toHaveText("response");
      await search.fill("working");
      await expect(badge).toHaveText(waiting);
      await search.fill("");
    }
    assert.equal(await label.getAttribute("role"), "status");
    assert.equal(await elapsed.textContent(), "Turn elapsed 2m 10s");
    assert.equal(await messages.innerText(), originalText);
    assert.doesNotMatch(await p.locator("body").innerText(), /private-fixture|faster model/i);
    assert(await label.evaluate((el) => {
      const range = new Range();
      range.selectNodeContents(el);
      const rect = range.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
    }));
    await p.evaluate(() => {
      window.responseLabelChanges = [];
      new MutationObserver(() => {
        window.responseLabelChanges.push(document.getElementById("turn-state-label").textContent);
      }).observe(document.getElementById("turn-state-label"), { subtree: true, childList: true, characterData: true });
    });
    buffering(first, turn.id, true);
    buffering(second, turn.id, false);
    buffering(first, "older-turn", false);
    status(first, active(["waitingOnApproval"]));
    await expectLabel("Waiting for approval");
    await expect(header).toHaveText("Approval");
    status(first, active(["waitingOnUserInput"]));
    await expectLabel("Waiting for your input");
    await expect(header).toHaveText("Needs input");
    status(first, active());
    await expectLabel(waiting);
    assert.deepEqual(await p.evaluate(() => window.responseLabelChanges), [
      "Waiting for approval", "Waiting for your input", waiting,
    ]);
    buffering(first, turn.id, false);
    await expectLabel("Working");
    buffering(first, turn.id, true);
    await expectLabel(waiting);
    const originalHeader = await header.elementHandle();
    send("item/agentMessage/delta", {
      threadId: first,
      turnId: turn.id,
      itemId: "message",
      delta: " while working",
    });
    await p
      .locator('[data-item-id="message"]')
      .getByText(/while working/)
      .waitFor();
    await expectLabel("Working");
    assert.equal(await composer.inputValue(), "Unsent status fixture");
    buffering(first, turn.id, true);
    assert(
      await header.evaluate((el, previous) => el === previous, originalHeader),
      "Streaming preserves the header's running animation",
    );
    await originalHeader.dispose();
    await elapsed.getByText("Turn elapsed 2m 10s", { exact: true }).waitFor();
    assert(await p.locator("#turn-state-label[role=status]").isVisible());
    assert(
      await elapsed.evaluate((n) => !n.closest('[role="status"],[aria-live]')),
    );
    assert(
      await bar.evaluate(
        (n) =>
          n.getBoundingClientRect().bottom <=
          document.getElementById("message").getBoundingClientRect().top,
      ),
    );
    await p.evaluate(() => {
      window.clockMutations = [];
      for (const id of ["messages", "turn-state-label"]) {
        new MutationObserver(() => window.clockMutations.push(id)).observe(
          document.getElementById(id),
          { subtree: true, childList: true, characterData: true },
        );
      }
    });
    await p.evaluate(now => { Date.now = () => now; }, time.getTime() + 1000);
    await elapsed.getByText("Turn elapsed 2m 11s", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.clockMutations), []);
    status(second, active(["waitingOnUserInput"]));
    send(
      "item/commandExecution/requestApproval",
      { threadId: second, turnId: "unrelated", command: "echo sample" },
      70,
    );
    status(first, active(["waitingOnApproval"]));
    await expectLabel("Waiting for approval");
    await indicator(label, false);
    await indicator(header, false);
    if (!mobile) await indicator(badge, false);
    status(first, active(["waitingOnUserInput"]));
    await expectLabel("Waiting for your input");
    await indicator(label, false);
    await indicator(header, false);
    status(first, active());
    await expectLabel("Working");
    const scope = { threadId: first, turnId: turn.id };
    send(
      "item/commandExecution/requestApproval",
      { ...scope, command: "echo sample" },
      71,
    );
    await expectLabel("Waiting for approval");
    assert.equal(await header.getAttribute("data-status"), "approval");
    await indicator(header, false);
    send("serverRequest/resolved", { threadId: first, requestId: 71 });
    await expectLabel("Working");
    await indicator(header, true);
    send("item/tool/requestUserInput", { ...scope, questions: [] }, 72);
    await expectLabel("Waiting for your input");
    assert.equal(await header.getAttribute("data-status"), "input");
    await indicator(header, false);
    send("serverRequest/resolved", { threadId: first, requestId: 72 });
    await expectLabel("Working");
    send("turn/completed", {
      threadId: first,
      turn: { ...turn, status: "completed" },
    });
    status(first, idle);
    await bar.waitFor({ state: "hidden" });
    if (!mobile) await indicator(badge, false);
    status(second, idle);
    await select(second);
    await p
      .locator("#conversation-title")
      .getByText(rows[1].name, { exact: true })
      .waitFor();
    assert(!(await bar.isVisible()));
    const noTime = { id: "no-time", items: [], status: "inProgress" };
    histories.set(second, [noTime]);
    status(second, active());
    send("turn/started", { threadId: second, turn: noTime });
    await expectLabel("Working");
    assert.equal(await elapsed.textContent(), "");
    buffering(second, noTime.id, true);
    await expectLabel(waiting);
    socket.close();
    await p.waitForFunction(
      () => document.getElementById("connection").dataset.state !== "connected",
    );
    assert(!(await bar.isVisible()));
    assert.equal(await header.getAttribute("data-status"), "working");
    await indicator(header, false);
    await expectLabel("Working");
    assert.equal(await elapsed.textContent(), "");
    send("turn/completed", {
      threadId: second,
      turn: { ...noTime, status: "completed" },
    });
    status(second, idle);
    await bar.waitFor({ state: "hidden" });
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const b = await engine.launch(
    engine === chromium
      ? {
          executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
        }
      : {},
  );
  try {
    for (const mobile of [false, true]) await run(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

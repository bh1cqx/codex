const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000001",
  turnId = "review";
const items = [
  {
    id: "prompt",
    type: "userMessage",
    content: [
      { type: "text", text: "Check the report reader and its sample inputs." },
    ],
  },
  {
    id: "update",
    type: "agentMessage",
    phase: "commentary",
    text: "The input samples are ready. I’m comparing the last two results.",
  },
];
async function open(browser, width, working = true, plan = false) {
  const mobile = width < 761,
    ctx = await browser.newContext({
      viewport: { width, height: 844 },
      hasTouch: mobile,
      isMobile: mobile,
      colorScheme: "dark",
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
    }),
    p = await ctx.newPage(),
    writes = [],
    queued = [];
  await p.clock.setFixedTime(new Date("2026-05-29T03:01:00Z"));
  const mode = {
    mode: plan ? "plan" : "default",
    settings: { model: "gpt-5.4", reasoning_effort: "medium" },
  };
  const thread = {
    id,
    name: "Review report reader",
    cwd: "/workspace/reports",
    status: { type: working ? "active" : "idle" },
    canAcceptDirectInput: true,
    model: "gpt-5.4",
  };
  await fixture([id], ({ id: seq, method, peer, params }) => {
    const reply = (result) => peer.send(JSON.stringify({ id: seq, result }));
    if (method === "web/preferences/get")
      reply({ colorScheme: "dark", palette: "codex" });
    else if (method === "thread/list")
      reply({
        data: params.sectionId || params.sourceKinds?.length ? [] : [thread],
        nextCursor: null,
      });
    else if (method === "thread/resume")
      reply({
        thread,
        model: "gpt-5.4",
        collaborationMode: mode,
        initialTurnsPage: {
          data: [
            {
              id: turnId,
              status: working ? "inProgress" : "completed",
              startedAt: 1780023420,
              items,
            },
          ],
          nextCursor: null,
        },
      });
    else if (method === "thread/queue/list")
      reply({ data: queued, nextCursor: null });
    else if (
      [
        "turn/interrupt",
        "turn/steer",
        "thread/queue/add",
        "turn/start",
      ].includes(method)
    ) {
      writes.push({ method, params });
      if (method === "thread/queue/add") {
        const entry = { id: "queued-1", input: params.input };
        queued.push(entry);
        reply({ queuedSubmission: entry });
        peer.send(
          JSON.stringify({
            method: "thread/queue/changed",
            params: { threadId: id },
          }),
        );
      } else reply({});
    } else return false;
    return true;
  })(p);
  await p.goto(`${origin}/?thread=${id}#token=test`);
  await p.locator("#messages [data-item-id=update]").waitFor();
  await p.waitForFunction(
    () => !document.getElementById("attach-image").disabled,
  );
  return { p, ctx, writes };
}
async function geometry(p) {
  return p.evaluate(() => {
    const rect = (n) => {
      const r = n.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const buttons = [...document.querySelectorAll(".composer-tools button")]
      .filter((n) => n.checkVisibility())
      .map((n) => ({ id: n.id, ...rect(n) }));
    return {
      area: rect(document.querySelector(".composer-area")),
      form: rect(document.getElementById("composer")),
      textarea: rect(document.getElementById("message")),
      status: rect(document.getElementById("composer-status")),
      turn: rect(document.getElementById("turn-status")),
      buttons,
      overflow: document.documentElement.scrollWidth - innerWidth,
      textareaFont: getComputedStyle(document.getElementById("message"))
        .fontSize,
    };
  });
}
async function verify(browser, width) {
  const phone = width < 761;
  for (const working of [true, false]) {
    const { p, ctx, writes } = await open(browser, width, working, working);
    try {
      const form = p.locator("#composer"),
        text = form.getByRole("textbox", { name: "Message Codex" });
      const action = (name) => form.getByRole("button", { name, exact: true });
      const activate = (btn) => (phone ? btn.tap() : btn.click());
      const stop = action("Stop"),
        queue = action("Queue"),
        send = action(working ? "Steer" : "Send");
      await send.waitFor();
      assert(await send.isDisabled());
      if (working) {
        assert(await queue.isDisabled());
        assert(await stop.isEnabled());
        await form
          .locator("#composer-status")
          .getByText("Plan mode", { exact: phone })
          .waitFor();
      } else {
        assert(!(await stop.isVisible()));
        assert(!(await queue.isVisible()));
      }
      for (const name of [
        "Attach files",
        "Choose a command",
        "Mention a skill",
      ])
        assert(await action(name).isEnabled());
      const message = "Check the sample.";
      await text.fill(message);
      assert(await send.isEnabled());
      const size = await geometry(p);
      assert.equal(size.overflow, 0);
      assert(Number.parseFloat(size.textareaFont) >= 16);
      const visible = size.buttons;
      const bottom = visible[0].y + visible[0].h / 2;
      for (const b of visible) {
        assert(
          Math.abs(b.y + b.h / 2 - bottom) <= 1,
          `${width}px: ${b.id} moved to a second tool row`,
        );
        if (phone)
          assert(
            b.w >= 44 && b.h >= 44 && b.x >= 0 && b.x + b.w <= width + 1,
            `${b.id} has a ${b.w}×${b.h} phone touch target`,
          );
      }
      if (phone && working) {
        const status = size.status;
        for (const b of visible)
          assert(
            status.y + status.h <= b.y + 1 ||
              b.y + b.h <= status.y + 1 ||
              b.x + b.w <= status.x + 1 ||
              status.x + status.w <= b.x + 1,
            "Plan mode text stays outside button targets",
          );
      }
      const ids = working ? ["stop", "queue-message", "send"] : ["send"];
      for (const id of ids) {
        const b = form.locator("#" + id);
        const label = b.locator("span");
        if (phone)
          assert(!(await label.isVisible()), `${id} is an icon on phones`);
        else
          assert(
            await label.isVisible(),
            `${id} retains its desktop action text`,
          );
      }
      const mainIcon = await send.locator("svg use").getAttribute("href");
      if (working) {
        const iconRefs = await Promise.all(
          ids.map((id) =>
            form.locator("#" + id + " svg use").getAttribute("href"),
          ),
        );
        assert.equal(new Set(iconRefs).size, 3);
        const queuedText = "Keep every sample in the report. ".repeat(8).trim();
        await text.fill(queuedText);
        await activate(queue);
        await p.waitForFunction(
          () => !document.getElementById("message").value,
        );
        assert.equal(writes.at(-1).method, "thread/queue/add");
        assert.equal(writes.at(-1).params.input[0].text, queuedText);
        const queued = p.locator("#queued"),
          summary = queued.locator("summary");
        await queued.waitFor();
        if (phone) {
          const state = await p.locator("#turn-status").boundingBox(),
            count = await summary.boundingBox();
          assert(
            state.y < count.y + count.height &&
              count.y < state.y + state.height,
            "Working and the queue count fit on one row",
          );
          await activate(summary);
          await queued.getByRole("button", { name: /^Read queued message: Keep every sample/ }).waitFor();
          const expanded = await queued.boundingBox();
          assert(
            Math.abs(expanded.width - size.form.w) <= 1,
            `Expanded queue is ${expanded.width}px wide; composer is ${size.form.w}px`,
          );
          assert(
            await queued
              .getByRole("button", { name: /^Move to draft/ })
              .evaluate((n) => {
                const b = n.getBoundingClientRect();
                return (
                  b.right <= innerWidth &&
                  document.elementFromPoint(
                    b.x + b.width / 2,
                    b.y + b.height / 2,
                  ) === n
                );
              }),
            "Move to draft stays in view and receives taps for long queued messages",
          );
          await activate(summary);
        }
        await text.fill("Use the latest result.");
        await send.focus();
        await p.keyboard.press("Enter");
        await p.waitForFunction(
          () => !document.getElementById("message").value,
        );
        assert.equal(writes.at(-1).method, "turn/steer");
        assert.equal(writes.at(-1).params.expectedTurnId, turnId);
        await activate(stop);
        await p.waitForFunction(
          () => !document.getElementById("stop").disabled,
        );
        assert.equal(writes.at(-1).method, "turn/interrupt");
      } else {
        await text.press("Control+Enter");
        await p.waitForFunction(
          () => !document.getElementById("message").value,
        );
        assert.equal(writes.at(-1).method, "turn/start");
      }
      await text.fill("/btw Check a separate sample");
      const side = action("Side chat");
      assert(await side.isEnabled());
      assert.equal(await side.getAttribute("id"), "send");
      assert.notEqual(
        await side.locator("svg use").getAttribute("href"),
        mainIcon,
      );
      assert.equal(await text.inputValue(), "/btw Check a separate sample");
    } finally {
      await ctx.close();
    }
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const width of [320, 390, 430, 1280]) await verify(b, width);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { open, geometry };

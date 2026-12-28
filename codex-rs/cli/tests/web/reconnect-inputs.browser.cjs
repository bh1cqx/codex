const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000019";
const turn = {
  id: "review-turn",
  status: "completed",
  items: [
    {
      id: "choose",
      type: "agentMessage",
      phase: "final_answer",
      delivery: "async",
      text: "",
      questions: [
        {
          title: "Which cartons should we inspect?",
          options: ["West", "East"],
        },
      ],
    },
  ],
};
async function verify(browser, mode) {
  const p = await browser.newPage({
    viewport: { width: mode === "main" ? 1240 : 320, height: 720 },
    isMobile: mode === "fixed",
    hasTouch: mode === "fixed",
  });
  p.setDefaultTimeout(6000);
  let peer,
    blocked = false,
    connections = 0,
    rpcs = [];
  await fixture([id], (q) => {
    if (q.peer !== peer) {
      peer = q.peer;
      connections++;
    }
    if (q.method) rpcs.push(q.method);
    if (q.method === "web/catalogViews/owner") {
      peer.send(
        JSON.stringify({
          id: q.id,
          result: { owner: "a".repeat(64), accountPrincipal: true },
        }),
      );
      return true;
    }
    if (q.method === "initialize" && blocked) {
      peer.close({ code: 1001, reason: "Test disconnected" });
      return true;
    }
    if (q.method === "thread/resume") {
      peer.send(
        JSON.stringify({
          id: q.id,
          result: {
            thread: {
              id,
              name: "Warehouse inventory",
              status: { type: "idle" },
              source: "cli",
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        }),
      );
      return true;
    }
    return false;
  })(p);
  const before = () =>
    p.evaluate(() =>
      window.dispatchEvent(
        new Event("codex:before-reconnect-reload", { cancelable: true }),
      ),
    );
  try {
    await p.goto(
      `${origin}/?${mode === "fixed" ? "view=session&" : ""}thread=${id}#token=test`,
    );
    const card = p.locator("#messages .feedback-request");
    await card.waitFor();
    const own = card.getByLabel("Your own answer");
    await own.fill("The sealed blue cartons.");
    assert(await before());
    blocked = true;
    peer.close({ code: 1001, reason: "Private restart" });
    await p.waitForFunction(
      () =>
        document.querySelector("#connection").dataset.state === "disconnected",
    );
    assert.equal(await before(), false);
    const dialog = p.locator("#reconnect-inputs");
    await dialog.waitFor();
    assert.equal(
      await dialog.locator("textarea").inputValue(),
      "The sealed blue cartons.",
    );
    assert.equal(
      await p
        .locator("#reconnect-title")
        .evaluate((f) => f === document.activeElement),
      true,
    );
    await p.locator("#reconnect-later").click();
    await dialog.waitFor({ state: "hidden" });
    const review = p.locator("#reconnect-review");
    assert(await review.isVisible());
    const noticePosition = () =>
      p.locator("#notice").evaluate((node) => getComputedStyle(node).position);
    assert.equal(await noticePosition(), "static");
    if (mode === "main") {
      await p.locator("#preferences").click();
      await p.locator("#dialog[open] > #reconnect-review").waitFor();
      assert.equal(await noticePosition(), "static");
      await p.keyboard.press("Escape");
      await p.locator("body > #reconnect-review").waitFor();
    }
    await review.click();
    await dialog.waitFor();
    await p.evaluate(() => {
      window.fixtureRetries = 0;
      window.addEventListener("codex:retry-reconnect", (e) => {
        window.fixtureRetries++;
        window.fixturePayload = e.detail;
      });
    });
    await p.evaluate(() => {
      const field = document.getElementById("message");
      field.value = "New unsaved carton count";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      sessionStorage.removeItem(
        `codex-draft:${new URL(location.href).searchParams.get("thread")}`,
      );
    });
    await p.locator("#reconnect-proceed").click();
    assert.equal(await p.evaluate(() => window.fixtureRetries), 1);
    assert.equal(await before(), false);
    assert.deepEqual(
      await dialog
        .locator("textarea")
        .evaluateAll((fields) => fields.map((f) => f.value)),
      ["The sealed blue cartons.", "New unsaved carton count"],
    );
    await p.locator("#reconnect-proceed").click();
    assert(await before());
    assert(!rpcs.includes("turn/start") && !rpcs.includes("turn/steer"));
    blocked = false;
    await p.waitForFunction(
      () => document.querySelector("#connection").dataset.state === "connected",
    );
    await dialog.waitFor({ state: "hidden" });
    assert(await review.isHidden());
    assert.equal(await noticePosition(), "fixed");
    await card.waitFor();
    assert.equal(await before(), true);
  } finally {
    await p.close();
  }
}
async function clearHeldInputs(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  let socket, offline = false;
  await fixture([id], (request) => {
    socket = request.peer;
    if (offline && request.method === "initialize") {
      socket.close({ code: 1001, reason: "Updating" });
      return true;
    }
    return false;
  })(page);
  await page.addInitScript(id => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.endsWith("codex-draft:" + id) || key.includes("codex-attachment-body:"))
        throw new DOMException("Full", "QuotaExceededError");
      save.call(this, key, value);
    };
    window.retries = 0;
    window.addEventListener("codex:retry-reconnect", () => window.retries++);
  }, id);
  const mayReload = () => page.evaluate(() => window.dispatchEvent(
    new Event("codex:before-reconnect-reload", { cancelable: true }),
  ));
  try {
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const message = page.locator("#message:enabled");
    await message.fill("Unsaved description");
    await page.locator("#send:enabled").waitFor();
    await page.locator("#image-files").setInputFiles({
      name: "cart.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    await page.getByText("Reattach after reload", { exact: true }).waitFor();
    offline = true;
    socket.close({ code: 1001, reason: "Updating" });
    await page.locator("#connection[data-state=disconnected]").waitFor({ state: "attached" });
    assert.equal(await mayReload(), false);
    await page.locator("#reconnect-later").evaluate(button => {
      const dialog = button.closest("dialog");
      window.focusAfterClose = new Promise(resolve => {
        dialog.addEventListener("close", () => resolve(document.activeElement?.id), { once: true });
      });
      button.addEventListener("click", () => {
        const input = document.getElementById("message");
        input.focus();
        input.select();
      }, { once: true });
    });
    await page.locator("#reconnect-later").click();
    assert.equal(await page.evaluate(() => window.focusAfterClose), "message");
    await page.keyboard.press("Backspace");
    assert.equal(await message.inputValue(), "");
    assert.equal(await page.evaluate(() => window.retries), 0);
    await page.locator("#reconnect-review").click();
    assert.deepEqual(await page.locator("#reconnect-items strong").allTextContents(), ["cart.png"]);
    await page.locator("#reconnect-later").click();
    await page.getByRole("button", { name: "Remove cart.png", exact: true }).click();
    assert.equal(await page.evaluate(() => window.retries), 1);
    assert.equal(await mayReload(), true);
  } finally {
    await page.close();
  }
}

async function reattach(browser, variant) {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let peer,
    attachment = 0,
    who = "a",
    hold = false,
    reply,
    ownerChecks = 0,
    answers = 0,
    question = turn;
  await fixture([id], (req) => {
    if (peer !== req.peer) {
      peer = req.peer;
      attachment++;
    }
    if (variant === "mixed" && req.method === "initialize") {
      peer.send(JSON.stringify({ id:req.id, result:{ userAgent:"codex/0.181.0", webSavedOpening:true } }));
      return true;
    }
    if (req.method === "web/catalogViews/owner") {
      ownerChecks++;
      const finish = () =>
        peer.send(
          JSON.stringify({
            id: req.id,
            result: {
              owner: who.repeat(64),
              accountPrincipal: variant !== "weak",
            },
          }),
        );
      if (hold) {
        reply = finish;
      } else finish();
      return true;
    }
    if (req.method === "thread/resume") {
      peer.send(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id,
              name: "Private inventory",
              source: "cli",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [question], nextCursor: null },
          },
        }),
      );
      return true;
    }
    if (variant === "mixed" && req.method === "thread/queue/list") {
      peer.send(JSON.stringify({ id:req.id, result:{ data:[{
        id:"queued", input:[{type:"text",text:"Original queue value",text_elements:[]}],
      }], nextCursor:null } }));
      return true;
    }
    if (["turn/start", "turn/steer", "web/queue/edit"].includes(req.method)) answers++;
    return false;
  })(page);
  function requestQuantity(message) {
    peer.send(
      JSON.stringify({
        id: 81,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: id,
          turnId: null,
          mode: "form",
          serverName: "inventory",
          message,
          requestedSchema: {
            type: "object",
            properties: { quantity: { type: "string", title: "Quantity" } },
            required: ["quantity"],
          },
        },
      }),
    );
  }
  try {
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const asyncAnswer = page
      .locator("#messages .feedback-request")
      .getByLabel("Your own answer");
    let box = asyncAnswer;
    if (variant === "mcp-prompt") {
      await asyncAnswer.waitFor();
      requestQuantity("How many cartons should we inspect?");
      box = page.locator("#requests .mcp-form").getByLabel("Quantity");
    }
    await box.fill("Saved before reconnect");
    if (variant === "mixed") {
      await page.locator("#queued summary").click();
      await page.locator("#queued-list .queue-edit").click();
      await page.getByRole("dialog", {name:"Edit queued message"}).getByRole("textbox").fill("Keep my queue edit");
    }
    await page.waitForTimeout(100);
    assert(ownerChecks >= 1);
    if (variant === "owner") who = "b";
    if (variant === "options") {
      question = structuredClone(turn);
      question.items[0].questions[0].options = ["North", "East"];
    }
    if (variant === "late" || variant === "mixed") hold = true;
    const wait = page.waitForFunction(
      () => document.querySelector("#connection").dataset.state !== "connected",
    );
    peer.close({ code: 1001, reason: "Transient fixture close" });
    await wait;
    await page.waitForFunction(
      () => document.querySelector("#connection").dataset.state === "connected",
    );
    if (variant === "mcp-prompt") {
      await asyncAnswer.waitFor();
      requestQuantity("How many cartons should we return?");
    }
    await box.waitFor();
    if (hold) {
      await box.fill("Latest local edit");
      assert(reply);
      reply();
    }
    await page.waitForTimeout(250);
    assert.equal(
      await box.inputValue(),
      variant === "same"
        ? "Saved before reconnect"
        : hold
          ? "Latest local edit"
          : "",
    );
    if (variant === "weak") {
      await page
        .getByRole("button", { name: "Review saved answers", exact: true })
        .click();
      assert.equal(
        await page.locator("#reconnect-items textarea").inputValue(),
        "Saved before reconnect",
      );
      assert(await page.locator("#reconnect-proceed").isHidden());
    }
    if (variant === "owner" || variant === "options")
      assert(await page.locator("#reconnect-review").isHidden());
    if (variant === "mixed") {
      await page.getByRole("button", {name:"Review saved edits"}).click();
      assert.equal(await page.locator("#reconnect-items textarea").inputValue(), "Keep my queue edit");
    }
    assert.deepEqual(errors, []);
    assert.equal(answers, 0);
    assert(attachment >= 2);
  } finally {
    await page.close();
  }
}

async function recoverOnSignal(browser) {
  const page = await browser.newPage();
  const errors = [], calls = [];
  const peers = new Set();
  let last;
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install({ time: new Date("2027-04-15T12:00:00Z") });
  await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { configurable: true, value: true }));
  await fixture([id], ({ peer, method }) => {
    last = peer;
    peers.add(peer);
    calls.push(method);
    return false;
  })(page);
  const online = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  const visible = (value) => page.evaluate(show => {
    Object.defineProperty(document, "hidden", { configurable: true, value: !show });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: show ? "visible" : "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  async function shown(state) {
    for (let frame = 0; frame < 12; frame++) {
      if (await page.locator("#connection").getAttribute("data-state") === state) return;
      await page.clock.runFor(16);
    }
    assert.fail("Connection did not reach " + state);
  }
  async function disconnected() {
    last.close({ code: 1001, reason: "Connection interrupted" });
    await shown("disconnected");
  }
  try {
    await page.goto(origin + "/?anonymous");
    await online();
    assert.equal(peers.size, 0);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const draftKey = "codex-draft:" + id;
    await page.evaluate(key => sessionStorage.setItem(key, "Keep my note"), draftKey);
    await page.clock.pauseAt(new Date("2027-04-15T12:00:05Z"));
    await disconnected();
    await visible(false);
    await online();
    await online();
    await page.clock.runFor(100);
    assert.equal(peers.size, 1);
    await visible(true);
    await online();
    await page.clock.runFor(100);
    await shown("connected");
    assert.equal(peers.size, 2);
    await disconnected();
    await visible(false);
    await page.evaluate(() => Object.defineProperty(navigator, "onLine", { configurable: true, value: false }));
    await visible(true);
    await online();
    await page.clock.runFor(100);
    assert.equal(peers.size, 2);
    await page.evaluate(() => Object.defineProperty(navigator, "onLine", { configurable: true, value: true }));
    await online();
    await online();
    await page.clock.runFor(100);
    await shown("connected");
    assert.equal(peers.size, 3);
    await page.clock.runFor(2_100);
    assert.equal(peers.size, 3);
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), draftKey), "Keep my note");
    assert(!calls.some(method => ["turn/start", "turn/steer", "thread/start", "web/preferences/update"].includes(method)));
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium,
      b = await engine.launch();
    try {
      await recoverOnSignal(b);
      await clearHeldInputs(b);
      for (const mode of ["main", "fixed"]) await verify(b, mode);
      for (const variant of [
        "same",
        "owner",
        "options",
        "late",
        "mixed",
        "weak",
        "mcp-prompt",
      ])
        await reattach(b, variant);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

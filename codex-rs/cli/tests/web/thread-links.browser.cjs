const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const [owner, source, side, temporary] = [1, 2, 3, 5].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);
const child = "019e60fc-0518-7c21-9596-980fe97225bb";
const missing = "019e60fc-0518-7c21-9596-980fe97225bc";
const delayed = "019e60fc-0518-7c21-9596-980fe97225bd";
const orphan = "019e60fc-0518-7c21-9596-980fe97225be";
const native = (id) => `codex://threads/${id}`;
const link = (label, id) => `[${label}](${native(id)})`;
const message = [
  link("Nested agent", child),
  link("Saved side", side),
  link("Missing", missing),
  link("Temporary", temporary),
  link("Orphan", orphan),
  link("Delayed", delayed),
  "[Guide](./guide.md)",
  "[Website](https://example.org/)",
  link("Uppercase ID", child.toUpperCase()),
  `[Wrong scheme](Codex://threads/${child})`,
  link("Extra path", `${child}/extra`),
  link("Query", `${child}?x=1`),
  link("Fragment", `${child}#fragment`),
  link("Encoded ID", `%30${child.slice(1)}`),
  `![Image](${native(child)})`,
  "`" + link("Inline code", child) + "`",
  "\n\n```md\n" + link("Fenced", child) + "\n```",
].join(" ");
const draft = "Keep my current draft";

async function check(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  ctx.setDefaultTimeout(6000);
  const page = await ctx.newPage(),
    sides = backend(false),
    reads = [],
    visits = [];
  let delayedRead;
  const mainUrl = `${origin}/?thread=${source}`;
  const record = (id) => ({
    id,
    cwd: "/project",
    name: id === child ? "Worker" : "Source",
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: id !== child,
    ...(id === child ? { parentThreadId: owner } : {}),
  });
  function rpc(q) {
    const { id, method, params, peer } = q,
      target = params?.threadId;
    const send = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === "initialize") {
      send({
        webSavedOpening: true,
        buildCommit: "a".repeat(40),
        webServerBuildCommit: (touch ? "b" : "a").repeat(40),
      });
      return true;
    }
    if (method === "thread/read" || method === "thread/readMetadata") {
      reads.push(target);
      assert.equal(method, touch ? "thread/read" : "thread/readMetadata");
      assert.deepEqual(params, touch ? { threadId: target, includeTurns: false } : { threadId: target });
      if (target === orphan) {
        send({ thread: { ...record(orphan), attachedToThreadId: missing } });
        return true;
      }
      if (target === delayed) {
        delayedRead({ peer, release: () => send({ thread: record(target) }) });
        return true;
      }
      if (target === missing) {
        peer.send(
          JSON.stringify({
            id,
            error: { code: -1, message: "Missing fixture conversation" },
          }),
        );
        return true;
      }
      if (target === child) {
        send({ thread: record(target) });
        return true;
      }
      return sides.handle({ ...q, method: "thread/read" });
    }
    if (method === "thread/resume") {
      visits.push(target);
      if (target === source || target === child) {
        const items = [
          {
            id: "answer",
            type: "agentMessage",
            text: target === child ? "Worker result." : message,
          },
        ];
        send({
          thread: record(target),
          initialTurnsPage: {
            data: [{ id: "turn", status: "completed", items }],
            nextCursor: null,
          },
        });
        return true;
      }
    }
    return sides.handle(q);
  }
  try {
    await fixture([source, owner, child], rpc)(ctx);
    page.setDefaultTimeout(5000);
    const body = page.locator('[data-item-id="answer"] .rich');
    const target = (name) => body.getByRole("link", { name, exact: true });
    const follow = (name) =>
      touch ? target(name).tap() : target(name).press("Enter");
    const field = page.locator("#message");
    async function holdLookup() {
      const held = new Promise((resolve) => {
        delayedRead = resolve;
      });
      await follow("Delayed");
      return held;
    }
    async function stillAtSource() {
      await target("Nested agent").waitFor();
      assert.equal(page.url(), mainUrl);
      assert.equal(await field.inputValue(), draft);
    }
    await page.goto(mainUrl + "#token=test");
    await target("Nested agent").waitFor();
    assert.deepEqual(await body.getByRole("link").allTextContents(), [
      "Nested agent",
      "Saved side",
      "Missing",
      "Temporary",
      "Orphan",
      "Delayed",
      "Guide",
      "Website",
    ]);
    assert.deepEqual(
      reads.filter((id) =>
        [child, side, temporary, delayed, missing].includes(id),
      ),
      [],
    );
    assert.equal(
      await target("Nested agent").getAttribute("href"),
      `${origin}/?thread=${encodeURIComponent(native(child))}`,
    );
    const copies = await target("Nested agent").evaluate(async (node) => {
      const { selectionMarkdown, messageText } = await import(
        "/copy-markdown.js"
      );
      const range = document.createRange();
      range.selectNode(node);
      return [
        selectionMarkdown(node.closest(".rich"), range),
        messageText(node.closest(".rich"), "plain"),
      ];
    });
    assert.equal(copies[0], link("Nested agent", child));
    assert(
      copies[1].startsWith("Nested agent Saved side") &&
        !copies[1].includes("?thread="),
    );
    await field.fill(draft);
    await follow("Missing");
    await page
      .locator("#notice")
      .filter({ hasText: "Missing fixture conversation" })
      .waitFor();
    await stillAtSource();
    await follow("Temporary");
    await page
      .getByText("This conversation has no saved transcript.", { exact: true })
      .waitFor();
    await stillAtSource();
    await follow("Orphan");
    await page
      .locator("#notice")
      .filter({ hasText: "Missing fixture conversation" })
      .waitFor();
    await stillAtSource();
    assert(!visits.includes(orphan));
    assert(!visits.includes(missing) && !visits.includes(temporary));
    const slow = await holdLookup();
    await follow("Delayed");
    assert.equal(reads.filter(id => id === delayed).length, 1);
    await follow("Nested agent");
    await page.getByText("Worker result.", { exact: true }).waitFor();
    assert.equal(page.url(), `${origin}/?thread=${child}`);
    assert(await field.isDisabled());
    assert.equal(sides.opened.length, 0);
    slow.release();
    await page.goBack();
    await stillAtSource();
    assert(!visits.includes(delayed));
    const staleSocket = await holdLookup();
    staleSocket.peer.close({ code: 1001, reason: "Fixture reconnect" });
    await page.waitForFunction(
      () => document.querySelector("#connection").dataset.state !== "connected",
    );
    await page.waitForFunction(
      () => document.querySelector("#connection").dataset.state === "connected",
    );
    await stillAtSource();
    assert(!visits.includes(delayed));
    const beforeSide = reads.length;
    await follow("Saved side");
    await page.getByText("Saved side response", { exact: true }).waitFor();
    assert.equal(page.url(), `${origin}/?thread=${owner}&side=${side}`);
    assert.deepEqual(reads.slice(beforeSide, beforeSide + 2), [side, owner]);
    assert(await field.isDisabled());
    assert.deepEqual(sides.opened.at(-1), {
      threadId: owner,
      mode: "reuse",
      sideThreadId: side,
    });
    await page.goBack();
    await stillAtSource();
    const pending = await holdLookup();
    pending.peer.send(
      JSON.stringify({ method: "account/updated", params: {} }),
    );
    pending.release();
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    await stillAtSource();
    assert(!visits.includes(delayed));
    const newTab = ctx.waitForEvent("page");
    await target("Saved side").click({ modifiers: ["Control"] });
    const tab = await newTab;
    await tab.getByText("Saved side response", { exact: true }).waitFor();
    assert.equal(tab.url(), `${origin}/?thread=${owner}&side=${side}`);
    await tab.close();
    await stillAtSource();
    await page.goto(`${origin}/?thread=${source}&view=session#token=test`);
    await target("Nested agent").waitFor();
    const opened = ctx.waitForEvent("page");
    await follow("Nested agent");
    const detachedTarget = await opened;
    await detachedTarget.getByText("Worker result.", { exact: true }).waitFor();
    assert.equal(detachedTarget.url(), `${origin}/?thread=${child}`);
    assert.equal(page.url(), `${mainUrl}&view=session`);
    assert.equal(await field.inputValue(), draft);
    await detachedTarget.close();
    const https = "https://console.example.org";
    await fixture([source, owner, child], rpc, https)(ctx);
    await ctx.addInitScript((site) => {
      if (location.origin === site)
        sessionStorage.setItem("codex-web-token", "signed-in-fixture");
    }, https);
    await page.goto(`${https}/?thread=${source}`);
    await target("Nested agent").waitFor();
    const handled = await target("Nested agent").evaluate((anchor) => {
      return [
        { ctrlKey: true },
        { metaKey: true },
        { shiftKey: true },
        { button: 1 },
      ].map((options) => {
        const type = options.button ? "auxclick" : "click";
        let canceled;
        document.addEventListener(
          type,
          (event) => {
            canceled = event.defaultPrevented;
            event.preventDefault();
          },
          { once: true },
        );
        anchor.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, ...options }),
        );
        return canceled;
      });
    });
    assert.deepEqual(handled, [false, false, false, false]);
    await page.goto(`${https}/?thread=${source}&view=session`);
    await target("Nested agent").waitFor();
    const background = ctx.waitForEvent("page");
    await follow("Nested agent");
    const openedTab = await background;
    await openedTab.getByText("Worker result.", { exact: true }).waitFor();
    assert.equal(openedTab.url(), `${https}/?thread=${child}`);
    assert.equal(page.url(), `${https}/?thread=${source}&view=session`);
    await openedTab.close();
    await page.goto(`${origin}/?thread=${side}&linked=1#token=test`);
    await page.getByText("Saved side response", { exact: true }).waitFor();
    assert.equal(page.url(), `${origin}/?thread=${owner}&side=${side}`);
    for (const invalid of [
      native(child.toUpperCase()),
      `https://example.org/${child}`,
      `//example.org/${child}`,
    ]) {
      await page.goto(
        `${origin}/?thread=${encodeURIComponent(invalid)}#token=test`,
      );
      await page
        .getByText("Invalid conversation link.", { exact: true })
        .waitFor();
      assert(!reads.includes(invalid) && !visits.includes(invalid));
    }
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

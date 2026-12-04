const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const row = (n, name) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name,
  cwd: "/project",
  updatedAt: n,
  status: { type: "idle" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
});
const first = row(1, "First session"),
  second = row(2, "Second session"),
  created = row(3, "Created session");

async function verify(
  browser,
  phone,
  action,
  sameOwner,
  setup = fixture,
  url = origin + "/#token=test",
) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(4000);
  let owner = first,
    socket,
    complete;
  const writes = [];
  try {
    await setup([], ({ id, peer, method, params }) => {
      if (
        method === "thread/list" &&
        !params.sourceKinds?.length &&
        !params.sectionId &&
        !params.includedThreadIds &&
        !params.archived
      )
        socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/list")
        send({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : [owner],
          nextCursor: null,
        });
      else if (method === "thread/read" || method === "thread/resume")
        send({
          thread: [first, second, created].find(
            (t) => t.id === params.threadId,
          ),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (["thread/start", "thread/fork"].includes(method)) {
        writes.push({ method, params });
        complete = () => send({ thread: created });
      } else if (["thread/name/set", "thread/unsubscribe"].includes(method)) {
        writes.push({ method, params });
        send({});
      } else return false;
      return true;
    })(page);
    await page.goto(url);
    const entry = (session) =>
      page.locator(`.session-row[data-thread-id="${session.id}"]`);
    const editor = page.locator("#message");
    const tap = (button) => (phone ? button.tap() : button.click());
    await entry(first).waitFor();
    if (action === "dialog") {
      await tap(page.locator("#new-session"));
      await tap(
        page
          .locator("#dialog-actions")
          .getByRole("button", { name: "Create session" }),
      );
    } else {
      await tap(entry(first));
      await page.locator("#message:enabled").waitFor();
      if (action === "fork") {
        await editor.fill("Original draft");
        await tap(page.locator("#thread-actions"));
        await tap(page.locator('[data-action="fork"]'));
      } else {
        await editor.fill("/new Original title");
        await page
          .locator("#composer")
          .evaluate((form) =>
            form.requestSubmit(document.querySelector("#send")),
          );
      }
    }
    for (let n = 0; !complete && n < 80; n++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert(complete, "Native create or fork request started");
    owner = sameOwner ? first : second;
    socket.send(
      JSON.stringify({
        method: "account/updated",
        params: sameOwner
          ? { reason: "workspaceRoutingReady" }
          : { authMode: "chatgpt" },
      }),
    );
    if (!sameOwner && action === "command") {
      await page.locator("#back").evaluate((button) => button.click());
      await tap(entry(second));
      await page.locator("#message:enabled").waitFor();
      await editor.fill("Second session draft");
    } else if (!sameOwner) {
      await page
        .locator("#query")
        .evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
    }
    complete();
    if (sameOwner) {
      await page
        .locator("#conversation-title")
        .filter({
          hasText: action === "command" ? "Original title" : created.name,
        })
        .waitFor();
      await page.waitForURL(
        (url) => url.searchParams.get("thread") === created.id,
      );
      if (action === "command")
        assert.equal(
          writes.find((w) => w.method === "thread/name/set")?.params.threadId,
          created.id,
        );
    } else {
      for (
        let n = 0;
        !writes.some(
          (w) =>
            w.method === "thread/unsubscribe" &&
            w.params.threadId === created.id,
        ) && n < 80;
        n++
      )
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert(
        writes.some(
          (w) =>
            w.method === "thread/unsubscribe" &&
            w.params.threadId === created.id,
        ),
      );
      assert.equal(await entry(created).count(), 0);
      assert.equal(
        new URL(page.url()).searchParams.get("thread"),
        action === "dialog"
          ? null
          : action === "command"
            ? second.id
            : first.id,
      );
      assert(!writes.some((w) => w.method === "thread/name/set"));
      if (action === "command") {
        assert.equal(await editor.inputValue(), "Second session draft");
        assert.equal(
          await page.evaluate(
            (id) => sessionStorage.getItem("codex-draft:" + id),
            first.id,
          ),
          "/new Original title",
        );
      } else if (action === "fork")
        assert.equal(await editor.inputValue(), "Original draft");
    }
    assert.equal(
      writes.filter(
        (w) => w.method === "thread/start" || w.method === "thread/fork",
      ).length,
      1,
    );
  } finally {
    await page.close();
  }
}
module.exports = { verify };
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true])
        for (const action of ["dialog", "command", "fork"])
          for (const sameOwner of [false, true])
            await verify(browser, phone, action, sameOwner);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

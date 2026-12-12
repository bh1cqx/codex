const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { openDiffControl } = require("./diff-mobile-controls.cjs");

const session = "00000000-0000-4000-8000-000000000001";
const file = "src/notes.txt";
const draft = "An unsent draft";
const selected = "#diff-changes [data-line-selected]";
const observed = (page) =>
  page
    .locator(selected)
    .evaluateAll((nodes) =>
      nodes
        .map((n) => [
          n.closest(".diff-edit").dataset.turnId,
          n.dataset.patchLine,
          n.textContent,
        ])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    );

function change(id, word, tail = "") {
  return {
    type: "fileChange",
    id,
    status: "completed",
    changes: [
      {
        path: file,
        kind: { type: "update" },
        diff: `@@ -4,3 +4,3 @@\n-${word} four\n-${word} five\n-${word} six\n+${word} red\n+${word} blue\n+${word} green\n${tail}`,
      },
    ],
  };
}

async function verify(browser, phone) {
  const viewport = { width: phone ? 390 : 1280, height: 800 };
  const context = await browser.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
  });
  context.setDefaultTimeout(6000);
  const input = (node) => (phone ? node.tap() : node.click());
  const calls = [],
    errors = [];
  let layout = "unified",
    variant = "original",
    writable = true,
    unread = false,
    holdOlder;
  const older = {
    id: "earlier",
    status: "completed",
    items: [change("initial", "birch")],
  };
  context.on("page", (p) =>
    p.on("pageerror", (error) => errors.push(error.message)),
  );
  try {
    await fixture([session], ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      calls.push(method);
      if (method === "web/preferences/get") {
        send({
          diffLayout: layout,
          activityGroups: "expanded",
          palette: "github",
          colorScheme: "system",
        });
      } else if (method === "thread/resume" || method === "thread/read") {
        const items = [
          change("sibling", "cedar"),
          change(
            variant === "replaced" ? "replacement" : "second",
            "birch",
            variant === "changed" ? "@@ -90 +90 @@\n-before\n+after\n" : "",
          ),
        ];
        if (variant === "ambiguous")
          items[1].changes.push({ ...items[1].changes[0] });
        if (variant === "identical sibling")
          items.splice(1, 0, change("extra", "birch"));
        items.push({
          id: "reply",
          type: "agentMessage",
          phase: "final_answer",
          text: "Review the changes.",
        });
        send({
          thread: {
            id: session,
            name: "Recorded changes",
            cwd: "/project",
            status: { type: "idle" },
            canAcceptDirectInput: writable,
          },
          initialTurnsPage: {
            data: [{ id: "recent", status: "completed", items }],
            nextCursor: "old",
          },
          readState: {
            firstUnread: unread ? { type: "turn", turnId: "recent" } : null,
            revision: "sample",
          },
        });
      } else if (method === "thread/turns/list" && params.cursor === "old") {
        const finish = () => send({ data: [older], nextCursor: null });
        if (holdOlder) {
          holdOlder({
            finish,
            fail: () =>
              peer.send(
                JSON.stringify({
                  id,
                  error: { code: -32000, message: "Earlier turns unavailable" },
                }),
              ),
          });
          holdOlder = null;
        } else finish();
      } else return false;
      return true;
    })(context);

    const main = await context.newPage();
    async function open() {
      unread = false;
      await main.goto(`${origin}/?thread=${session}#token=fixture`);
      await main.locator('[data-item-id="second"] summary').waitFor();
      await main.locator("#message").fill(draft);
    }
    async function pick(turn, word, side, last, indices) {
      const options = main.locator("#diff-options-toggle");
      if (phone && (await options.getAttribute("aria-expanded")) === "true")
        await input(options);
      const card = main
        .locator(`.diff-edit[data-turn-id="${turn}"]`)
        .filter({ hasText: `-${word} four` });
      await input(card.locator(`[data-${side}-line="4"]`));
      const end = card.locator(`[data-${side}-line="${last}"]`);
      if (phone) {
        await input(
          main.getByRole("button", { name: "Extend range", exact: true }),
        );
        await input(end);
      } else await end.click({ modifiers: ["Shift"] });
      await main.waitForFunction(
        (n) =>
          document.querySelectorAll("#diff-changes [data-line-selected]")
            .length === n,
        indices.length,
      );
      const rows = await observed(main);
      assert.deepEqual(
        rows.map((r) => Number(r[1])),
        indices,
      );
      assert(rows.every(([t, , text]) => t === turn && text.includes(word)));
      assert(await main.locator("#diff-ask").isEnabled());
      return rows;
    }
    async function detach() {
      unread = true;
      await openDiffControl(main, "options");
      const [page] = await Promise.all([
        context.waitForEvent("page"),
        input(main.getByRole("button", { name: "Pop out diff", exact: true })),
      ]);
      await page.locator("#diff-panel[open] .diff-edit pre").first().waitFor();
      assert.equal(await page.evaluate(() => window.opener), null);
      return page;
    }
    async function restored(page, rows) {
      await page.locator("#diff-ask:enabled").waitFor();
      assert.deepEqual(await observed(page), rows);
      assert.equal(await page.locator(".diff-viewed:checked").count(), 0);
    }
    async function roundTrip(rows) {
      const initial = main.url();
      const page = await detach();
      const url = new URL(page.url());
      assert(
        url.searchParams.has("pick"),
        "Pop out omitted the selected patch rows",
      );
      for (const key of ["thread", "side", "diff", "turn", "scope"])
        assert.equal(
          url.searchParams.get(key),
          new URL(initial).searchParams.get(key),
        );
      assert.equal(url.hash, "");
      assert.doesNotMatch(
        decodeURIComponent(url.href),
        /cedar|birch|four|five|six|red\n|blue|green|token=/,
      );
      await restored(page, rows);
      if (phone) await page.setViewportSize(viewport);
      await page.reload();
      await restored(page, rows);
      assert.equal(page.url(), url.href);
      assert.equal(main.url(), initial);
      assert.equal(await main.locator("#message").inputValue(), draft);
      assert.deepEqual(await observed(main), rows);
      return page;
    }
    async function declined(page) {
      const status = page.locator(
        "#diff-ask-bar[data-feedback] #diff-line-status",
      );
      await status.waitFor();
      assert((await status.textContent()).trim());
      assert(await page.locator("#diff-ask").isDisabled());
      assert.deepEqual(await observed(page), []);
    }
    async function delayHistory(page, href) {
      const next = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("No earlier-turn request")),
          6000,
        );
        holdOlder = (request) => {
          clearTimeout(timer);
          resolve(request);
        };
      });
      const [request] = await Promise.all([
        next,
        page.goto(href + "#token=fixture"),
      ]);
      await page
        .locator('.diff-edit[data-turn-id="recent"] pre')
        .first()
        .waitFor();
      assert.equal(
        await page.locator('.diff-edit[data-turn-id="earlier"]').count(),
        0,
      );
      return request;
    }

    await open();
    await input(main.locator("#show-diff"));
    const ordinary = await detach();
    assert.equal(new URL(ordinary.url()).searchParams.has("pick"), false);
    assert(await ordinary.locator("#diff-ask").isDisabled());
    await ordinary.close();
    const olderRows = await pick("earlier", "birch", "old", 6, [1, 2, 3]);
    const history = await roundTrip(olderRows);
    const olderUrl = history.url();
    await history.close();
    const slow = await context.newPage();
    const held = await delayHistory(slow, olderUrl);
    await input(
      slow
        .locator(".diff-edit")
        .filter({ hasText: "-cedar four" })
        .locator('[data-new-line="5"]'),
    );
    const manual = await observed(slow);
    assert.deepEqual(manual, [["recent", "5", "+cedar blue\n"]]);
    held.finish();
    await slow.locator('.diff-edit[data-turn-id="earlier"] pre').waitFor();
    await slow.locator("#diff-progress").waitFor({ state: "hidden" });
    await slow.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await restored(slow, manual);
    await slow.close();

    const retry = await context.newPage();
    (await delayHistory(retry, olderUrl)).fail();
    await retry.locator("#diff-retry").waitFor();
    assert(await retry.locator("#diff-ask").isDisabled());
    assert.deepEqual(await observed(retry), []);
    await input(retry.locator("#diff-retry"));
    await restored(retry, olderRows);
    await retry.close();

    await open();
    await input(
      main
        .locator('[data-item-id="second"] summary')
        .getByRole("link", { name: `View changes for ${file}` }),
    );
    const first = await roundTrip(
      await pick("recent", "cedar", "new", 6, [4, 5, 6]),
    );
    const siblingUrl = first.url();
    await first.close();
    const recentRows = await pick("recent", "birch", "new", 6, [4, 5, 6]);
    const fileView = await roundTrip(recentRows);
    const url = new URL(fileView.url());
    assert.notEqual(url.href, siblingUrl);
    assert.equal(url.searchParams.get("turn"), "recent");
    assert.equal(url.searchParams.get("diff"), file);
    const fresh = await context.newPage();
    await fresh.goto(url.href + "#token=fixture");
    await restored(fresh, recentRows);
    assert.equal(fresh.url(), url.href);
    await openDiffControl(fresh, "files");
    await input(fresh.locator("#diff-all"));
    await fresh.waitForFunction(
      () => !new URL(location.href).searchParams.has("pick"),
    );
    assert(await fresh.locator("#diff-ask").isDisabled());
    await fresh.close();
    variant = "identical sibling";
    await fileView.reload();
    await restored(fileView, recentRows);
    const recent = fileView.locator('.diff-edit[data-turn-id="recent"]');
    assert.equal(
      await recent.nth(2).locator("[data-line-selected]").count(),
      recentRows.length,
    );
    for (variant of ["changed", "replaced", "ambiguous"]) {
      await fileView.reload();
      await declined(fileView);
    }
    variant = "original";
    writable = false;
    await fileView.reload();
    await fileView.getByRole("button", { name: "Copy link to selected lines" }).waitFor();
    assert.deepEqual(await observed(fileView), recentRows);
    assert(await fileView.locator("#diff-ask").isDisabled());
    writable = true;
    const changedRows = JSON.parse(url.searchParams.get("pick"));
    const mask = Buffer.from(changedRows[3], "base64");
    mask[0] ^= 1 << 5;
    changedRows[3] = mask.toString("base64");
    url.searchParams.set("pick", JSON.stringify(changedRows));
    await fileView.goto(url.href);
    await declined(fileView);
    url.searchParams.set("pick", "malformed");
    await fileView.goto(url.href);
    await declined(fileView);
    await fileView.close();

    layout = "split";
    await open();
    await input(
      main.locator(
        '.turn-recap[data-turn-id="recent"] a[title="Review this turn’s changes"]',
      ),
    );
    const mixed = await roundTrip(
      await pick("recent", "birch", "old", 5, [1, 2, 4]),
    );
    assert.equal(new URL(mixed.url()).searchParams.get("scope"), "turn");
    layout = "unified";
    await mixed.reload();
    const rows = await observed(main);
    await restored(mixed, rows);
    unread = false;
    await input(mixed.locator("#diff-ask"));
    await mixed.waitForFunction(() =>
      document.querySelector("#message")?.value.includes("+birch red"),
    );
    const quoted = await mixed.locator("#message").inputValue();
    assert(quoted.includes("-birch four\n-birch five\n+birch red\n"));
    assert(!quoted.includes("birch six") && !quoted.includes("cedar"));
    assert(!new URL(mixed.url()).searchParams.has("pick"));
    assert.equal(await main.locator("#message").inputValue(), draft);
    assert.deepEqual(await observed(main), rows);
    await mixed.close();

    await main.evaluate(() => {
      const cards = document.querySelectorAll(".diff-edit");
      const first = cards[0].querySelector(
        '[data-old-line="4"] .diff-line-text',
      );
      const last = cards[1].querySelector(
        '[data-old-line="4"] .diff-line-text',
      );
      document
        .getSelection()
        .setBaseAndExtent(first, 0, last, last.childNodes.length);
    });
    await main
      .getByText("Select lines within one patch.", { exact: true })
      .waitFor();
    const cross = await detach();
    assert.equal(new URL(cross.url()).searchParams.has("pick"), false);
    assert(await cross.locator("#diff-ask").isDisabled());
    assert.deepEqual(
      calls.filter((m) =>
        [
          "turn/start",
          "turn/steer",
          "thread/queue/add",
          "thread/start",
          "thread/readState/update",
          "web/catalog/readState/update",
        ].includes(m),
      ),
      [],
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

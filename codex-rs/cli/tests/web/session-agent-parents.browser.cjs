const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const path = "/root/review";

function session(n, name, parent) {
  return {
    id: id(n), name, cwd: "/workspace", updatedAt: 100 - n, status: { type: "idle" },
    source: parent ? { subAgent: { thread_spawn: { parent_thread_id: id(parent), agent_path: path } } } : "cli",
    ...(parent && { parentThreadId: id(parent), threadSource: "subagent" }),
  };
}

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: { width, height: 740 }, hasTouch: touch, isMobile: touch });
  const first = session(1, "Design review"), older = session(2, "Release review");
  const title = "Review findings", left = session(3, title, 1), right = session(4, title, 2);
  const legacy = { ...session(5, "Earlier agent", 2), source: "subAgent" };
  const fork = { ...session(6, "Saved copy", 1), forkedFromId: left.id };
  const remote = session(7, "Transcript result", 2), orphan = session(8, "Transcript result", 99);
  const rows = [first, older, left, right, legacy, fork];
  const errors = [], writes = [];
  let socket;
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([], ({ id: seq, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") { socket = peer; send({ webCatalogOccurrenceSearch: true, userAgent: "codex/0.177.4" }); }
      else if (method === "web/preferences/get" && touch)
        send({ palette: "github", colorScheme: "system", fontFamilies: { list: "verdana", title: "georgia" } });
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        const included = params.includedThreadIds;
        const data = rows.filter(row => !params.archived && !params.sectionId &&
          (!included || included.includes(row.id)) && (row !== older || included) &&
          (row.parentThreadId ? kinds.some(kind => kind.startsWith("subAgent")) : !kinds.length || kinds.includes("cli")));
        send({ data, nextCursor: null });
      } else if (method === "thread/search") {
        const query = params.searchTerm.toLowerCase();
        const results = query === title.toLowerCase() ? [session(3, title, 2)] : query === "transcript" ? [remote, orphan] : [];
        send({ data: results.map(thread => ({ thread, snippet: "Transcript match" })), nextCursor: null });
      } else if (method === "thread/turns/list") send({ data: [], nextCursor: null });
      else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") writes.push([method, params.threadId]);
        send({ thread: rows.find(row => row.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else {
        if (["thread/start", "thread/fork", "turn/start", "turn/steer"].includes(method)) writes.push([method, params.threadId]);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(page.locator('button[aria-controls="session-agent-children-' + older.id + '"]')).toHaveAttribute("aria-expanded", "false");
    if (touch) await page.locator("#switch-session").tap(); else await page.keyboard.press("Control+k");
    const finder = page.locator("#navigator[open]"), input = finder.locator("#navigator-search");
    const result = thread => finder.locator('.navigator-option[data-color-session="' + thread.id + '"]');
    const parent = thread => result(thread).locator(".option-agent-parent");
    await expect(parent(left)).toHaveText("Parent · " + first.name);
    const titleFont = touch ? /Georgia/ : /Palatino/;
    await expect(result(left).locator(".finder-session-title")).toHaveCSS("font-family", titleFont);
    await expect(parent(left).locator(".option-parent-title")).toHaveCSS("font-family", titleFont);
    await expect(parent(legacy)).toHaveText("Parent · " + older.name);
    await expect(parent(first)).toHaveCount(0);
    await expect(parent(fork)).toHaveCount(0);
    await input.fill(title);
    await expect(finder.getByRole("button", { name: "Find matches in " + title })).toBeVisible();
    await expect(parent(left)).toHaveText("Parent · " + first.name);
    await expect(parent(right)).toHaveText("Parent · " + older.name);
    await expect(result(right)).toHaveAccessibleName(/Parent · Release review/);
    const selection = await input.getAttribute("aria-activedescendant");
    older.name = first.name;
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: older.id, threadName: older.name } }));
    for (const [child, owner] of [[left, first], [right, older]]) {
      const label = parent(child), number = label.locator(".option-parent-id");
      await expect(label).toContainText(owner.name);
      await expect(number).toHaveText(owner.id);
      await expect(result(child)).toHaveAccessibleName(new RegExp(owner.id));
      const box = await label.boundingBox(), inside = await number.boundingBox();
      assert(inside.width > 0 && inside.x >= box.x - 1 && inside.x + inside.width <= box.x + box.width + 1);
    }
    await expect(input).toHaveAttribute("aria-activedescendant", selection);
    await input.fill("transcript");
    await expect(parent(remote)).toHaveText("Parent · " + older.name);
    await expect(parent(orphan)).toHaveText("Parent · " + id(99));
    rows.splice(rows.indexOf(older), 1);
    socket.send(JSON.stringify({ method: "thread/archived", params: { threadId: older.id } }));
    await expect(parent(remote)).toHaveText("Parent · " + older.id);
    await input.fill(path);
    await expect(result(right).locator(".option-agent-path mark")).toHaveText(path);
    assert.deepEqual(writes, []);
    if (touch) await result(right).tap(); else await result(right).press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(right.id);
    assert(writes.every(([method, target]) => method === "thread/resume" && target === right.id));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width, touch] of [[1200, false], [320, true], [568, true]]) await check(browser, width, touch);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

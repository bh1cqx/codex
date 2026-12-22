const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({ viewport: { width: phone ? 320 : 1200, height: 760 }, hasTouch: phone, isMobile: phone });
  page.setDefaultTimeout(6000);
  const use = control => phone ? control.tap() : control.press("Enter");
  const thread = (suffix, name) => ({
    id: "00000000-0000-4000-8000-" + String(suffix).padStart(12, "0"),
    name, cwd: "/field", source: "cli", updatedAt: 1770000000, status: { type: "idle" }, historyMode: "paginated",
  });
  const loaded = thread(11, "copper title only"), both = thread(12, "Morning"), later = thread(13, "Evening");
  const archived = { ...thread(14, "Saved ledger"), archived: true };
  let compatibility = "current";
  const requests = [];
  const text = role => role === "user" ? "copper sample from me" : "copper sample in the reply";
  const hit = role => ({ turnId: "turn", turnCursor: "at-turn", itemId: role, role, snippet: text(role), snippetMatchRange: { start: 0, end: 6 } });
  const item = role => role === "user"
    ? { id: role, type: "userMessage", content: [{ type: "text", text: text(role) }], searchText: text(role) }
    : { id: role, type: "agentMessage", text: text(role), searchText: text(role) };
  const turn = { id: "turn", itemsView: "full", status: "completed", items: [item("assistant"), item("user")] };
  try {
    await fixture([loaded.id], ({ peer, id, method, params }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        send({ userAgent: "codex/0.180.0", webCatalogOccurrenceSearch: true, webArchiveOccurrences: true, webArchivePreview: true });
      } else if (method === "thread/list") {
        send({ data: params.sectionId ? [] : params.archived ? [archived] : [loaded], nextCursor: null });
      } else if (method === "thread/search") {
        requests.push({ method, params });
        assert.equal(params.currentAccountOnly, true);
        if (params.role && compatibility === "reject") {
          peer.send(JSON.stringify({ id, error: { code: -32601, message: "Unsupported browser request" } }));
          return true;
        }
        const scoped = params.role && compatibility === "current";
        const snippet = text(scoped ? params.role : "assistant");
        send({ data: [{ thread: params.archived ? archived : params.cursor ? later : both, snippet }],
          nextCursor: params.archived || params.cursor ? null : "more-messages",
          ...(scoped && { roleFilterApplied: true }) });
      } else if (method === "web/catalog/searchOccurrences" || method === "web/archive/searchOccurrences" || method === "thread/searchOccurrences") {
        requests.push({ method, params });
        // The occurrence endpoint can supply mixed but author-tagged hits.
        send({ data: [hit("assistant"), hit("user")], nextCursor: null });
      } else if (method === "thread/resume" && params.threadId === both.id) {
        send({ thread: both, initialTurnsPage: { data: [turn], nextCursor: null } });
      } else if (method === "thread/turns/list" && params.threadId === archived.id) {
        const target = params.webArchiveMatchItem;
        send({ data: [{ ...turn, items: target ? [item(target)] : turn.items }], nextCursor: null, backwardsCursor: "at-turn" });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const picker = page.locator("#navigator"), field = picker.locator("#navigator-search");
    const author = picker.getByLabel("Author", { exact: true });
    const rows = picker.locator(".navigator-option");
    const button = name => picker.getByRole("button", { name, exact: true });
    await use(page.locator("#switch-session"));
    await field.fill("copper");
    await expect(rows.filter({ hasText: loaded.name })).toBeVisible();
    await author.selectOption({ label: "You" });
    await expect(rows.filter({ hasText:  text("user") })).toHaveCount(1);
    await expect(rows.filter({ hasText:  loaded.name})).toHaveCount(0);
    await expect(picker.getByLabel("Match case")).toBeHidden();
    await use(button("More matches"));
    await expect(rows.filter({ hasText:  text("user") })).toHaveCount(2);
    assert(requests.some(x => x.method === "thread/search" && x.params.cursor === "more-messages" && x.params.role === "user"));
    await field.fill("copper sample");
    await expect(rows.filter({ hasText:  text("user") })).toHaveCount(1);
    assert.equal(requests.at(-1).params.role, "user");
    await field.fill("copper");
    await use(button("Find matches in Morning"));
    await expect(picker.locator("#navigator-title")).toHaveText("Search this conversation");
    await expect(author).toHaveValue("userMessage");
    await expect(rows.filter({ hasText:  text("user") })).toHaveCount(1);
    await expect(rows.filter({ hasText:  text("assistant") })).toHaveCount(0);
    assert(requests.some(x => x.method === "web/catalog/searchOccurrences" && x.params.role === "user"));
    await use(button("Close search"));
    await use(page.locator("#switch-session"));
    await field.fill("copper");
    await author.selectOption("agentMessage");
    await expect(rows.filter({ hasText:  text("assistant") })).toHaveCount(1);
    await use(button("Archived"));
    await expect(picker.locator("#navigator-title")).toHaveText("Archived messages");
    await expect(rows.filter({ hasText:  archived.name})).toBeVisible();
    await expect(author).toHaveValue("agentMessage");
    await author.selectOption("userMessage");
    await field.fill("copper sample");
    await expect(rows.filter({ hasText:  text("user") })).toHaveCount(1);
    assert(requests.some(x => x.params.archived && x.params.role === "user" && x.params.searchTerm === "copper sample"));
    await field.fill("copper");
    await use(picker.getByRole("gridcell", { name: /^Preview Saved ledger/ }));
    const preview = page.getByRole("dialog", { name: "Archived session preview" });
    await expect(preview.locator("#archive-match-position")).toHaveText("Match 1 of 1");
    await expect(preview.locator("article").filter({ hasText: text("user") })).toBeVisible();
    await expect(preview.locator("article").filter({ hasText: text("assistant") })).toHaveCount(0);
    assert(requests.some(x => x.method === "web/archive/searchOccurrences" && x.params.role === "user"));
    await use(preview.locator("#archive-preview-close"));
    for (const mode of ["ignore", "reject"]) {
      compatibility = mode;
      await author.selectOption("agentMessage");
      await expect(picker.getByText(/Choose Everyone to search both authors/)).toBeVisible();
      await expect(rows).toHaveCount(0);
      await author.selectOption("all");
      await expect(rows.filter({ hasText: text("assistant") })).toHaveCount(1);
      assert.equal(Object.hasOwn(requests.at(-1).params, "role"), false);
    }
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await verify(browser, phone); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

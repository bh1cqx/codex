const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 860 },
    isMobile: phone, hasTouch: phone,
  });
  page.setDefaultTimeout(6000);
  const ids = [1, 2, 3].map((n) => `10000000-0000-4000-8000-00000000000${n}`);
  const term = "[A+]", title = "Sign review";
  // The last cached word continues beyond the excerpt.
  const reply = ("Line for " + term + ". ").padEnd(235, "r") + " cafÉclair checks are complete.";
  const data = ids.map((id, i) => ({ id, name: title, cwd: "/gallery", historyMode: "paginated",
    updatedAt: 1800000030 - i, status: { type: "idle" }, canAcceptDirectInput: true }));
  const draft = "Review these notes.\n\nFinal [a+] is marked.";
  const filenames = ["été[1]-[A+].png", "Autre Été[1].jpg", "overview.png"];
  const rpc = [];
  const searches = [];
  const linkPrefix = "Confirm [a+] on the label. Read [the inlet](https://example.org/boundary-marker/" + "x".repeat(280);
  function history(id) {
    const prompt = id === ids[0] ? "Review [A+] at the entrance. Follow [the map](https://example.org/garden-marker)." : "Review [A+] at the Café entrance in İzmir.";
    return { id: "done", status: "completed", items: [
      { id: "p", type: "userMessage", content: id === ids[2] ? [{ type: "localImage", path: "/scan.png" }] : [{ type: "text", text: prompt }] },
      { id: "r", type: "agentMessage", text: id === ids[0] ? reply : linkPrefix + (id === ids[1] ? ")" : "") },
    ] };
  }
  const creationRequest = Promise.withResolvers(), occurrenceRequest = Promise.withResolvers();
  const recentRetry = Promise.withResolvers();
  let peer, offline = false, rejectCreation = false;
  try {
    await page.addInitScript(({ id, text, filenames }) => {
      sessionStorage.setItem(`codex-draft:${id}`, text);
      const entries = filenames.map((name, i) => ({ id: String(i), name, part: { type: "image" }, body: true }));
      sessionStorage.setItem(`codex-attachments:${id}`, JSON.stringify(entries));
    }, { id: ids[0], text: draft, filenames });
    await fixture(ids, (request) => {
      const { method, id, params } = request;
      peer = request.peer;
      if (offline && method === "initialize") { peer.close(); return true; }
      if (method === "thread/search" && params.searchTerm === "garden-marker") {
        if (params.sortKey === "created_at") {
          creationRequest.resolve(() => {
            rejectCreation = true;
            request.peer.send(JSON.stringify({ id, error: { code: -32602, message: "Unrecognized created_at sort key" } }));
          });
          return true;
        }
        if (rejectCreation) recentRetry.resolve();
      }
      if (method === "thread/resume" || method.endsWith("readState/update") ||
          method === "turn/start" || method === "thread/turns/list" || method === "thread/items/list") rpc.push(method);
      let result;
      if (method === "initialize") result = { webCatalogOccurrenceSearch: true };
      else if (method === "thread/list") result = { data: params.sectionId || params.sourceKinds?.length ? [] : data, nextCursor: null };
      else if (method === "thread/search" && params.searchTerm === "entrance") result = { data: [
        { thread: data[0], snippet: "" },
        { thread: data[1], snippet: "An earlier note about the ENTRANCE." },
      ], nextCursor: null };
      else if (method === "thread/turns/list") result = { data: [{ id: "done", status: "completed", items: [] }], nextCursor: null };
      else if (method === "thread/items/list") result = { data: history(params.threadId).items.reverse().map(item => ({ item })), nextCursor: null };
      else if (method === "thread/resume" || method === "thread/read") result = {
        thread: data.find(thread => thread.id === params.threadId),
        initialTurnsPage: { data: [history(params.threadId)], nextCursor: null },
      };
      else if (method === "thread/searchOccurrences" || method === "web/catalog/searchOccurrences") {
        searches.push(params);
        const boundary = params.searchTerm === "boundary-marker";
        const snippet = boundary ? (params.threadId === ids[2] ? linkPrefix : "Confirm [a+] on the label. Read the inlet")
          : history(params.threadId).items[0].content[0].text.replace("[the map](https://example.org/garden-marker)", "the map");
        const start = snippet.indexOf(params.searchTerm);
        result = { data: start < 0 ? [] : [{ turnId: "done", turnCursor: "done-anchor", itemId: boundary ? "r" : "p", role: boundary ? "assistant" : "user", snippet,
          snippetMatchRange: { start, end: start + params.searchTerm.length } }], nextCursor: null };
      }
      else return false;
      if (method === "web/catalog/searchOccurrences" && params.searchTerm === "garden-marker") {
        occurrenceRequest.resolve(() => request.peer.send(JSON.stringify({ id, result })));
        return true;
      }
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = (id) => page.locator(`#session-entry-${id}`);
    const query = page.locator("#query");
    const preview = page.getByRole("dialog", { name: "Session preview" });
    const draftPanel = preview.locator("#catalog-preview-draft");
    const draftText = preview.locator("#catalog-preview-draft-text");
    const files = preview.locator("#catalog-preview-draft-files li");
    const open = async (id) => {
      if (phone) {
        await row(id).locator(".row-more").tap();
        await page.getByRole("menuitem", { name: "Preview session" }).tap();
      } else await row(id).locator(".session-row").press("p");
      await preview.waitFor();
    };
    await row(ids[1]).locator(".snippet-line.agent").waitFor();
    assert.equal(reply.slice(236, 240), "cafÉ");
    const expectedReads = [...rpc];
    await query.fill("café");
    await row(ids[0]).locator("mark").filter({ hasText: "cafÉ" }).waitFor();
    await row(ids[1]).locator(".snippet-line.user mark").filter({ hasText: "Café" }).waitFor();
    if (phone) await page.locator("#catalog-search-options").tap();
    await page.locator("#search-all-sessions").click();
    const finder = page.locator("#navigator[open]");
    const finderInput = finder.locator("#navigator-search");
    const result = (id) => finder.locator(`#navigator-session-${id}`);
    const findMatches = (id) => finder.locator(`.find-in-result[data-session="${id}"]`);
    for (const [id, label, spelling] of [[ids[0], "Latest reply", "cafÉ"], [ids[1], "Latest prompt", "Café"]]) {
      const option = result(id);
      await option.waitFor();
      assert.deepEqual(await option.locator("small mark").allTextContents(), [spelling],
        `The finder should highlight the ${label.toLowerCase()} match`);
      assert((await option.innerText()).includes(label));
      assert(await option.getByText("/gallery", { exact: true }).isVisible());
      assert(await findMatches(id).isVisible());
    }
    await finderInput.fill("i\u0307zmir");
    await result(ids[1]).locator("mark").getByText("İzmir", { exact: true }).waitFor();
    await finderInput.fill("entrance");
    await result(ids[1]).locator("small mark").getByText("ENTRANCE", { exact: true }).waitFor();
    assert(!(await result(ids[1]).innerText()).includes("Latest prompt"));
    assert((await result(ids[0]).innerText()).includes("Latest prompt"));
    assert.equal(await result(ids[0]).locator("small mark").innerText(), "entrance");
    assert(await findMatches(ids[0]).isVisible());
    await finderInput.fill("1 image attached");
    await result(ids[2]).locator("mark").waitFor();
    assert.equal(await findMatches(ids[2]).count(), 0);
    await finderInput.fill("sign review");
    await result(ids[0]).locator("mark").waitFor();
    assert.equal(await finder.locator(".find-in-result").count(), 0);
    await finderInput.fill("review");
    await findMatches(ids[1]).waitFor();
    assert(await findMatches(ids[0]).isVisible());
    assert.equal(await findMatches(ids[2]).count(), 0);
    assert(!(await result(ids[1]).innerText()).includes("Latest prompt"));
    await finder.locator("#close-navigator").click();
    await open(ids[0]);
    const text = preview.locator("#catalog-preview-reply");
    assert((await text.textContent()).endsWith("cafÉ"), "The expanded preview must include the match already shown in the result row");
    assert.equal(await text.locator("mark").innerText(), "cafÉ");
    assert(await preview.locator("#catalog-preview-reply-ending").isVisible());
    assert(await draftPanel.isHidden());
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("notes");
    await row(ids[0]).locator(".snippet-line.user mark").waitFor();
    await open(ids[0]);
    assert.equal(await draftText.textContent(), draft);
    assert.equal(await draftText.locator("mark").innerText(), "notes");
    assert.deepEqual(await files.allTextContents(), []);
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("ÉTÉ[1]");
    await row(ids[0]).locator(".draft-attachment mark").waitFor();
    await open(ids[0]);
    assert(await draftText.isHidden());
    assert.equal(await draftText.textContent(), "");
    assert.deepEqual(await files.allTextContents(), filenames.slice(0, 2));
    assert.deepEqual(await files.locator("mark").allTextContents(), ["été[1]", "Été[1]"]);
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill(term);
    await row(ids[1]).locator(".snippet-line.agent mark").waitFor();
    await open(ids[0]);
    assert.equal(await text.locator("mark").innerText(), term);
    assert.equal(await preview.locator("#catalog-preview-prompt mark").innerText(), term);
    assert.equal(await draftText.locator("mark").innerText(), "[a+]");
    assert.deepEqual(await files.allTextContents(), [filenames[0]]);
    assert((await text.innerText()).endsWith("r"));
    await preview.getByRole("button", { name: "Next session" }).click();
    assert.equal(await text.locator("mark").innerText(), "[a+]");
    await text.locator("mark").evaluate(node => getSelection().selectAllChildren(node));
    data[1].name = "New sign review";
    peer.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[1], threadName: data[1].name } }));
    await preview.getByRole("heading", { name: "New sign review" }).waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), "[a+]");
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("");
    await open(ids[0]);
    assert.equal(await text.locator("mark").count(), 0);
    assert(await draftPanel.isHidden());
    assert((await text.innerText()).endsWith("r"));
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("sign review");
    await open(ids[1]);
    assert.equal(await preview.locator("#catalog-preview-title mark").innerText(), "sign review");
    await preview.getByRole("button", { name: "Close" }).click();
    const drafts = page.locator('#filters [data-filter="drafts"]');
    if (await drafts.isVisible()) await drafts.click();
    else await page.locator("#more-filters").selectOption("drafts");
    await query.fill(term);
    await open(ids[0]);
    assert.equal(await draftText.textContent(), draft);
    assert.equal(await draftText.locator("mark").innerText(), "[a+]");
    assert.deepEqual(await files.allTextContents(), filenames);
    assert.deepEqual(await files.locator("mark").allTextContents(), [term]);
    assert.deepEqual(rpc, expectedReads);
    await preview.getByRole("button", { name: "Close" }).click();
    await page.locator("#switch-session").click();
    await finderInput.fill("garden-marker");
    await finder.locator("#navigator-sort").click();
    const reject = await creationRequest.promise;
    const beforeCheck = [...rpc];
    await finder.getByRole("button", { name: `Check messages in ${title}` }).click();
    const finish = await occurrenceRequest.promise;
    reject();
    await recentRetry.promise;
    finish();
    await finder.getByText("The session matched the catalog search. No visible message contains these words.").waitFor();
    assert.equal(await finderInput.inputValue(), "garden-marker");
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.deepEqual(rpc, beforeCheck);
    assert(await finderInput.isEditable());
    assert.equal(await finder.getAttribute("aria-busy"), null);
    assert((await finder.getByRole("status").innerText()).includes("Showing last active first."));
    assert(await result(ids[0]).isVisible());
    await finderInput.fill("boundary-marker");
    assert.equal(await findMatches(ids[1]).innerText(), "Check messages");
    assert.equal(await findMatches(ids[2]).innerText(), "Check messages");
    await findMatches(ids[1]).click();
    await finder.getByText("The session matched the catalog search. No visible message contains these words.").waitFor();
    await findMatches(ids[2]).click();
    await finder.getByRole("heading", { name: "Search this conversation" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids[2]);
    await finder.locator(".navigator-option mark").getByText("boundary-marker", { exact: true }).waitFor();
    await finderInput.press("Escape");
    await page.locator("#switch-session").click();
    await finderInput.fill("Café");
    await findMatches(ids[1]).click();
    await finder.locator(".navigator-option mark").getByText("Café", { exact: true }).waitFor();
    assert.equal(await finderInput.inputValue(), "Café");
    assert.deepEqual(searches.map(s => [s.threadId, s.searchTerm]), [
      [ids[0], "garden-marker"], [ids[1], "boundary-marker"], [ids[2], "boundary-marker"], [ids[1], "Café"],
    ]);
    await finderInput.press("Escape");

    if (!phone) {
      await page.locator("#switch-session").click();
      await finderInput.fill("Café");
      await findMatches(ids[0]).waitFor();
    }
    offline = true;
    await peer.close();
    await page.waitForFunction(() => document.querySelector("#connection").dataset.state === "disconnected");
    if (phone) {
      await page.locator("#switch-session").click();
      await finderInput.fill("Café");
    }
    await result(ids[0]).waitFor();
    assert.equal(await findMatches(ids[0]).count(), 0);
    await findMatches(ids[1]).click();
    await finder.locator(".navigator-option mark").getByText("Café", { exact: true }).waitFor();
    assert.equal(await finderInput.inputValue(), "Café");
    assert.equal(searches.length, 4);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await verify(browser, phone); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });

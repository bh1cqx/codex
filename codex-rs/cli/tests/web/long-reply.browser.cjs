const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const id = "00000000-0000-4000-8000-000000000001";
  const lines = Array.from({ length: 510 }, (_, i) => `Line ${i} — ${"plain words ".repeat(24).trimEnd()}`);
  lines[257] += " Midpoint needle";
  const plain = lines.join("\n");
  const formattedLines = [...lines];
  formattedLines[257] = "A **Midpoint marker** and `survey data`.";
  formattedLines[256] += " [Field notes](https://example.org/notes)";
  const rich = formattedLines.join("\n");
  const richText = rich.replace("**Midpoint marker**", "Midpoint marker").replace("`survey data`", "survey data")
    .replace("[Field notes](https://example.org/notes)", "Field notes");
  const prompt = { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Report" }] };
  const message = (id, text) => ({ type: "agentMessage", id, text, phase: "final_answer" });
  const turn = { id: "turn", status: "completed", items: [prompt, message("formatted", rich), message("plain", plain)] };
  let peer, offline = false;
  try {
    await page.addInitScript(() => {
      window.splitTextUnits = 0;
      const split = Text.prototype.splitText;
      Text.prototype.splitText = function (offset) {
        window.splitTextUnits += this.length;
        return split.call(this, offset);
      };
    });
    await fixture([id], ({ id: rpcId, method, peer: connection }) => {
      if (offline && method === "initialize") { connection.close(); return true; }
      peer = connection;
      if (!["thread/read", "thread/resume", "thread/turns/list"].includes(method)) return false;
      const data = { data: [turn], nextCursor: null };
      const thread = { id, name: "Long report", cwd: "/project", status: { type: "idle" }, historyMode: "paginated" };
      const result = method === "thread/turns/list" ? data : { thread, initialTurnsPage: data };
      peer.send(JSON.stringify({ id: rpcId, result }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "#token=fixture");
    const body = page.locator('[data-item-id="plain"] > .rich');
    const chunks = body.locator(".reply-lines");
    await expect(chunks.first()).toBeAttached();
    const formatted = page.locator('[data-item-id="formatted"] > .rich');
    await expect(formatted.locator(".reply-lines").first()).toBeAttached();
    await expect(formatted.getByRole("link", { name: "Field notes" })).toHaveAttribute("href", "https://example.org/notes");
    await expect(formatted.locator("strong")).toHaveText("Midpoint marker");
    assert(await page.evaluate(bytes => window.splitTextUnits <= bytes, plain.length + rich.length),
      "Opening the reply must not repeatedly split the remaining text node.");
    assert.deepEqual(await formatted.evaluate(async el => {
      const { messageText } = await import("/copy-markdown.js");
      return [el.textContent, messageText(el, "raw"), messageText(el, "markdown")];
    }), [richText, richText, rich]);
    const copied = await body.evaluate(async el => {
      const { messageText } = await import("/copy-markdown.js");
      const selection = getSelection(), range = document.createRange();
      range.selectNodeContents(el.querySelector("p"));
      selection.removeAllRanges();
      selection.addRange(range);
      const selected = selection.toString();
      selection.removeAllRanges();
      return { selected, text: el.textContent, raw: messageText(el, "raw"), markdown: messageText(el, "markdown") };
    });
    for (const value of Object.values(copied)) assert.equal(value, plain);
    const middle = chunks.nth(5);
    await middle.evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect.poll(() => middle.evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 4);
      const glyph = range.getBoundingClientRect();
      return glyph.height > 0 && glyph.width > 0;
    })).toBe(true);
    await page.locator("#message").fill("Keep my draft");
    await expect(page.locator("#message")).toHaveValue("Keep my draft");
    offline = true;
    peer.close();
    await page.waitForFunction(() => document.querySelector("#connection").dataset.state === "disconnected");
    await page.locator("#find-prompt").click();
    const dialog = page.locator("#navigator[open]");
    await dialog.locator("#navigator-author select").selectOption("agentMessage");
    await dialog.locator("#navigator-search").fill("Midpoint needle");
    const matches = dialog.locator("#navigator-list .navigator-option");
    await expect(matches).toHaveCount(1);
    await matches.last().click();
    await expect(dialog).toBeHidden();
    const exactMatch = () => page.evaluate(() => {
      const [hit] = CSS.highlights.get("conversation-find") || [];
      if (hit?.toString() !== "Midpoint needle" || !hit.startContainer.parentElement.closest(".reply-lines")) return false;
      const shown = hit.getBoundingClientRect(), pane = document.getElementById("history").getBoundingClientRect();
      return shown.width > 0 && shown.top >= pane.top && shown.bottom <= pane.bottom;
    });
    await expect.poll(exactMatch).toBe(true);
    await page.waitForTimeout(150);
    assert(await exactMatch());
    await page.locator("#find-prompt").click();
    await dialog.locator("#navigator-search").fill("Midpoint marker");
    await expect(matches).toHaveCount(1);
    await matches.click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => page.evaluate(() => {
      const [hit] = CSS.highlights.get("conversation-find") || [];
      if (hit?.toString() !== "Midpoint marker" || !hit.startContainer.parentElement.closest(".reply-lines strong")) return false;
      const box = hit.getBoundingClientRect(), pane = document.getElementById("history").getBoundingClientRect();
      return box.width > 0 && box.top >= pane.top && box.bottom <= pane.bottom;
    })).toBe(true);
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try { await check(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

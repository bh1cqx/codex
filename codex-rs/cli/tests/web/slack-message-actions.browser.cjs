const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000081";
const historicalStartedAt = "2024-11-21T21:43:00.000Z";
const sameDayStartedAt = "2026-01-02T09:43:00.000Z";
const prompt = "OK";
const update = "Checking the short list.";
const code = "const cost = '$inspect';\n";
const result = "First line\nSecond line  \n";
const markdown = "**Ready** for review.\n\n```js\n" + code + "```";

async function verify(browser, width) {
  const mobile = width <= 390;
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    locale: "en-US",
    timezoneId: "UTC",
  });
  await page.clock.setFixedTime(new Date("2026-01-02T10:00:00Z"));
  const writes = [], errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const row = (id) => page.locator(`#messages [data-item-id="${id}"]`);
  const press = (button) => mobile ? button.tap() : button.click();
  const picker = page.getByRole("dialog", { name: "Send to Slack" });
  const items = [
    { type: "userMessage", id: "request", content: [{ type: "text", text: prompt }] },
    { type: "agentMessage", id: "progress", phase: "commentary", text: update },
    { type: "commandExecution", id: "run", command: "print-report", cwd: "/project", status: "completed", exitCode: 0, aggregatedOutput: result },
    { type: "plan", id: "plan", text: "Review the report." },
    { type: "agentMessage", id: "reply", phase: "final_answer", text: markdown },
  ];
  async function share(control, recipient, expected, saved = true) {
    await control.scrollIntoViewIfNeeded();
    await press(control);
    await picker.waitFor();
    const before = writes.length;
    if (saved) await press(picker.getByRole("group", { name: "Saved recipients" }).getByRole("button", { name: recipient, exact: true }));
    else await picker.getByRole("textbox", { name: "Recipient", exact: true }).fill(recipient);
    assert.equal(writes.length, before);
    await press(picker.getByRole("button", { name: "Send", exact: true }));
    await picker.waitFor({ state: "hidden" });
    assert.equal(writes.length, before + 1);
    const last = writes.at(-1);
    assert.equal(last.threadId, threadId);
    assert.equal(last.input.length, 1);
    const literal = last.input[0].text;
    assert.equal(literal.split("\n", 1)[0], `Send to ${JSON.stringify(recipient)} on Slack.`);
    assert.equal(literal.slice(literal.indexOf("\n\n") + 2), expected);
  }
  try {
    await fixture([threadId], ({ id, method, params, peer }) => {
      let response;
      if (method === "web/preferences/get") response = { palette: "github", colorScheme: "dark", copyFormat: "markdown",
        slackRecipients: ["#reviews", "@Dev Partner"], ...(width === 390 && { mobileFontSizes: { other: 24 } }) };
      else if (method === "thread/resume" || method === "thread/read") response = {
        thread: { id: threadId, name: "Report review", cwd: "/project", status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: true },
        initialTurnsPage: { data: [
          {
            id: "00000000-0000-4000-8001-000000000082", status: "completed", startedAt: Date.parse(sameDayStartedAt) / 1000,
            items: [{ type: "userMessage", id: "recent", content: [{ type: "text", text: "Thanks" }] }],
          },
          {
            id: "00000000-0000-4000-8001-000000000081", status: "completed", startedAt: Date.parse(historicalStartedAt) / 1000,
            items,
          },
        ], nextCursor: null },
      };
      else if (method === "turn/start") { writes.push(params); response = {}; }
      else return false;
      peer.send(JSON.stringify({ id, result: response }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await row("reply").waitFor();
    if (mobile) {
      await row("request").getByRole("button", { name: "Roll back to before this prompt" }).waitFor();
      for (const id of ["request", "progress", "reply", "recent"]) {
        const geometry = await row(id).locator(".byline").evaluate(header => {
          const time = header.querySelector("time"), speaker = header.querySelector(".speaker");
          const range = new Range();
          range.selectNodeContents(time);
          return {
            date: time.dateTime,
            timeBounds: time.getBoundingClientRect().toJSON(),
            fits: time.scrollWidth <= time.clientWidth + 1 && header.scrollWidth <= header.clientWidth + 1,
            lines: new Set([...range.getClientRects()].map(r => r.y)).size,
            speakerHeight: speaker.getBoundingClientRect().height,
            lineHeight: parseFloat(getComputedStyle(speaker).lineHeight),
            controls: [...header.querySelectorAll("button:not([hidden])")].map(b => b.getBoundingClientRect().toJSON()),
          };
        });
        assert.equal(geometry.date, id === "recent" ? sameDayStartedAt : historicalStartedAt);
        const maxLines = width === 390 || id === "request" || id === "recent" ? 1 : 2;
        assert(geometry.fits && geometry.lines >= 1 && geometry.lines <= maxLines, `Dated ${id} byline at ${width}px`);
        assert(geometry.controls.every(r => r.width >= 44 && r.height >= 44));
        if (id === "recent" && width === 320) {
          assert.equal(geometry.controls.length, 3);
          assert(geometry.controls.every(r => r.top < geometry.timeBounds.bottom && r.bottom > geometry.timeBounds.top),
            "A same-day timestamp fits beside the prompt actions");
        }
        if (Number.isFinite(geometry.lineHeight)) assert(geometry.speakerHeight <= Math.ceil(geometry.lineHeight));
      }
    }
    const draft = page.locator("#message");
    await draft.fill("Keep this draft.");
    const command = row("run");
    if (!(await command.locator(".command-output").isVisible())) await press(command.locator("summary"));
    await share(command.getByRole("button", { name: "Send command output to Slack" }), "#reviews", result);
    await share(row("request").getByRole("button", { name: "Send prompt to Slack" }), "@Dev Partner", prompt);
    await share(row("progress").getByRole("button", { name: "Send update to Slack" }), "Casey Lee", update, false);
    await share(row("plan").getByRole("button", { name: "Send plan to Slack" }), "#reviews", "Review the report.");
    await share(row("reply").getByRole("button", { name: "Send code to Slack" }), "#reviews", code);
    await share(row("reply").getByRole("button", { name: "Send reply to Slack" }), "#reviews", markdown);
    assert.equal(await draft.inputValue(), "Keep this draft.");
    assert.equal(new Set(writes.map((q) => q.clientUserMessageId)).size, 6);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const width of [1360, 320, 390]) await verify(browser, width); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });

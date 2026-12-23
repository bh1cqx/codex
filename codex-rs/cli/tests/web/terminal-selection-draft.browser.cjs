const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const [main, other, side] = [1, 2, 3].map(n => "00000000-0000-4000-8000-00000000000" + n);
const firstLine = "  failure " + "`".repeat(4);
const secondLine = "/status & <sample>";
const token = "failed-check";
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X6bUAAAAASUVORK5CYII=", "base64");
const fenced = (s, length = 3) => "`".repeat(length) + "text\n" + s + "\n" + "`".repeat(length);

async function check(browser, { width, height, touch, popout }) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const base = backend(), shells = [], modelRequests = [];
  const send = (peer, message) => peer.send(JSON.stringify(message));
  let ownerPeer;
  try {
    await context.addInitScript(() => {
      window.clipboardCalls = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        readText() { window.clipboardCalls.push("read"); throw Error("Clipboard unavailable"); },
        writeText() { window.clipboardCalls.push("write"); throw Error("Clipboard unavailable"); },
      } });
    });
    await fixture([main, other], req => {
      const { id, method, params, peer } = req;
      if (["turn/start", "turn/steer", "thread/queue/add", "thread/queue/set", "thread/sample"].includes(method))
        modelRequests.push(method);
      if (method === "thread/resume") {
        const owner = params.threadId;
        ownerPeer = peer;
        send(peer, { id, result: {
          thread: { id: owner, name: owner === side ? "Notes" : "Sample", cwd: "/project",
            status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: owner !== other,
            ...(owner === side ? { attachedToThreadId: main, forkedFromId: main, threadSource: "tui_side_chat" } : {}) },
          initialTurnsPage: { data: [], nextCursor: null },
        } });
      } else if (method === "web/terminal/open") {
        const number = shells.length + 1;
        shells.push({ peer, cols: params.cols, writes: [] });
        send(peer, { id, result: { shell: "sh", cwd: "/project" } });
        const lines = number === 1 ? [firstLine, secondLine, token, "$ "] : ["Second shell", "$ "];
        send(peer, { method: "web/terminal/output", params: { data: Buffer.from(lines.join("\r\n")).toString("base64") } });
      } else if (method === "web/terminal/write" || method === "web/terminal/resize") {
        const shell = shells.find(s => s.peer === peer);
        if (method === "web/terminal/write") shell.writes.push(Buffer.from(params.data, "base64").toString());
        else shell.cols = params.cols;
        send(peer, { id, result: {} });
      } else return base.handle(req);
      return true;
    })(context);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(7000);
    const hit = button => touch ? button.tap() : button.click();
    const panel = page.locator("#workspace-terminal"), add = page.locator("#terminal-add-draft");
    const chat = page.locator("#message"), query = panel.getByRole("searchbox");
    const edit = page.locator("#undo-recall");
    const rows = n => panel.locator("#terminal-pane-" + n + " .xterm-rows");
    const field = n => panel.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
    const search = async text => {
      if (await query.isHidden()) await hit(panel.locator("#terminal-find-toggle"));
      await query.fill(text);
      await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    };
    await page.goto(origin + (popout ? "/?view=session&thread=" + main : "/") + "#token=test");
    if (!popout) {
      await page.locator(".session-row").first().waitFor();
      await hit(page.locator("#toggle-workspace-terminal"));
      await search(token);
      await expect(add).toBeHidden();
      await page.keyboard.press("Control+Backquote");
      await hit(page.locator('.session-row[data-thread-id="' + main + '"]'));
    }
    await expect(chat).toBeEnabled();
    await chat.fill("Investigate this check.");
    await page.locator("#image-files").setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: image });
    await expect(page.locator("#attachments")).toContainText("sample.png");
    send(ownerPeer, { method: "turn/started", params: {
      threadId: main, turn: { id: "running", status: "inProgress", items: [] },
    } });
    await expect(page.locator("#send-label")).toHaveText("Steer");
    await chat.evaluate(el => el.setSelectionRange(2, 9, "backward"));
    if (popout && touch) {
      await hit(page.locator("#thread-actions"));
      await hit(page.getByRole("menuitem", { name: "Terminal", exact: true }));
    } else await chat.press("Control+Backquote");
    await expect(page.locator("#conversation")).toHaveCSS("overflow-y", "auto");
    await expect(rows(1)).toContainText(token);
    await expect(add).toBeHidden();
    await field(1).focus();
    await page.keyboard.insertText("unfinished command");
    await expect.poll(() => shells[0].writes.join("")).toBe("unfinished command");
    const writes = shells[0].writes.join("");
    const reader = page.getByRole("dialog", { name: "Terminal output", exact: true });
    const readerField = reader.getByRole("textbox"), readerAdd = reader.getByRole("button", { name: /Add to draft/ });
    await hit(panel.getByRole("button", { name: "Read terminal output" }));
    await expect(readerField).toBeFocused();
    await expect(readerAdd).toBeDisabled();
    await expect(readerAdd.locator("bdi")).toHaveText("Sample");
    await hit(reader.getByRole("button", { name: "Select lines" }));
    await readerField.press("Home");
    await readerField.press("Enter");
    await readerField.press("ArrowDown");
    await readerField.press("Enter");
    const readerText = firstLine + "\n" + secondLine;
    assert.equal(await readerField.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), readerText);
    const endpoints = await readerField.evaluate(el => [el.selectionStart, el.selectionEnd]);
    if (!touch) {
      await chat.evaluate(el => { el.hidden = true; el.value = "x".repeat(16 * 1024 * 1024 - 1); });
      await hit(readerAdd);
      await expect(reader.getByRole("alert")).toContainText("exceed the message size limit");
      await expect(reader).toBeVisible();
      assert.equal(await readerField.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), readerText);
      assert.equal(await chat.evaluate(el => el.value.length), 16 * 1024 * 1024 - 1);
      await chat.evaluate(el => {
        el.value = "Investigate this check."; el.hidden = false; el.setSelectionRange(2, 9, "backward");
      });
    }
    await readerAdd.dispatchEvent("pointerdown", { button: 0, isPrimary: true, pointerType: "mouse" });
    await readerField.evaluate((el, [start, end]) => el.setSelectionRange(start + 1, end), endpoints);
    await readerAdd.dispatchEvent("click", { detail: 1 });
    await expect(reader).toBeVisible();
    await expect(reader.getByRole("alert")).toBeHidden();
    await expect(chat).toHaveValue("Investigate this check.");
    await readerField.evaluate((el, [start, end]) => el.setSelectionRange(start, end), endpoints);
    await readerAdd.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(reader).toBeVisible();
    await page.keyboard.up("Enter");
    await expect(reader).toBeHidden();
    await expect(chat).toHaveValue("Investigate this check.\n\n" + fenced(readerText, 5));
    await expect(chat).toBeFocused();
    await hit(edit);
    await expect(chat).toHaveValue("Investigate this check.");
    assert.deepEqual(await chat.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), [2, 9, "backward"]);
    await expect(page.locator("#attachments")).toContainText("sample.png");
    // A new draft edit ends the reader's undo history before the next shell selection.
    await chat.fill("Investigate this check. ");
    await chat.fill("Investigate this check.");
    await chat.evaluate(el => el.setSelectionRange(2, 9, "backward"));
    assert.deepEqual(await page.evaluate(() => window.clipboardCalls), []);
    assert.equal(shells[0].writes.join(""), writes);
    await search(token);
    await expect(add).toBeVisible();
    const properHome = touch ? page.locator("#composer") : panel.locator(".terminal-toolbar");
    await expect(properHome.locator("#terminal-add-draft")).toBeVisible();
    const bounds = await add.boundingBox();
    if (touch) assert(bounds.height >= 44 && bounds.width >= 44);
    const priorRange = await chat.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]);
    await expect(edit).toBeHidden();
    await add.focus();
    send(shells[0].peer, { method: "web/terminal/output", params: {
      data: Buffer.from("\r\nAnother " + token + "\r\n").toString("base64"),
    } });
    await expect(panel.locator("#terminal-find-count")).toHaveText(/of 2$/);
    await expect(add).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(chat).toHaveValue("Investigate this check.");
    await expect(add).toBeFocused();
    await page.keyboard.up("Enter");
    let expected = "Investigate this check.\n\n" + fenced(token);
    await expect(chat).toHaveValue(expected);
    await expect(chat).toBeFocused();
    await expect(query).toHaveValue(token);
    await expect(page.locator("#attachments")).toContainText("sample.png");
    assert.deepEqual(await chat.evaluate(e => [e.selectionStart, e.selectionEnd]), [expected.length, expected.length]);
    assert.equal(shells[0].writes.join(""), writes);
    assert.deepEqual(modelRequests, []);

    await expect(edit).toHaveText("Undo added output");
    if (touch) await hit(edit);
    else await chat.press("Control+z");
    await expect(chat).toHaveValue("Investigate this check.");
    assert.deepEqual(await chat.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), priorRange);
    await expect(edit).toHaveText("Redo added output");
    await expect(page.locator("#attachments")).toContainText("sample.png");
    // A held Return on the redo button never reaches the composer.
    await edit.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(chat).toHaveValue("Investigate this check.");
    await expect(edit).toBeFocused();
    await page.keyboard.up("Enter");
    await expect(chat).toHaveValue(expected);
    await expect(chat).toBeFocused();
    await expect(edit).toHaveText("Undo added output");
    if (!touch) {
      await chat.press("Meta+z");
      await expect(chat).toHaveValue("Investigate this check.");
      await chat.press("Meta+Shift+z");
      await expect(chat).toHaveValue(expected);
      await chat.press("Control+z");
      await chat.press("Control+y");
      await expect(chat).toHaveValue(expected);
    } else {
      const historyInput = type => chat.evaluate((el, inputType) => !el.dispatchEvent(
        new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }),
      ), type);
      assert(await historyInput("historyUndo"));
      await expect(chat).toHaveValue("Investigate this check.");
      assert(await historyInput("historyRedo"));
      await expect(chat).toHaveValue(expected);
    }
    assert.equal(shells[0].writes.join(""), writes);
    assert.deepEqual(modelRequests, []);

    if (touch) await query.press("Escape");
    else {
      // Start dragging before the first paint after closing Find, then extend
      // the selection after the renderer has had time to resize.
      await query.evaluate(async (input, { cols, endColumn }) => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        const screen = document.querySelector("#terminal-pane-1 .xterm-screen");
        const lines = screen.querySelector(".xterm-rows").children;
        const first = lines[0].getBoundingClientRect();
        const second = lines[1].getBoundingClientRect();
        const cell = first.width / cols;
        function mouse(target, type, x, y, buttons) {
          target.dispatchEvent(new MouseEvent(type, {
            view: window, bubbles: true, cancelable: true, detail: 1, button: 0, buttons, clientX: x, clientY: y,
          }));
        }
        mouse(screen, "mousedown", first.x + cell * 0.1, first.y + first.height / 2, 1);
        mouse(document, "mousemove", first.x + cell * 2.2, first.y + first.height / 2, 1);
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        const endX = second.x + cell * (endColumn - 0.1);
        mouse(document, "mousemove", endX, second.y + second.height / 2, 1);
        mouse(document, "mouseup", endX, second.y + second.height / 2, 0);
      }, { cols: shells[0].cols, endColumn: secondLine.length });
      await hit(add);
      expected += "\n\n" + fenced(firstLine + "\n" + secondLine, 5);
      await expect(chat).toHaveValue(expected);
    }
    await hit(panel.locator("#terminal-maximize"));
    await expect(panel).toHaveAttribute("data-maximized", "");
    await expect(page.locator("#workspace")).toHaveCSS("visibility", "hidden");
    await search(secondLine);
    await expect(panel.locator(".terminal-toolbar #terminal-add-draft")).toBeVisible();
    await hit(add);
    expected += "\n\n" + fenced(secondLine);
    await expect(chat).toHaveValue(expected);
    await expect(chat).toBeFocused();
    await expect(panel).not.toHaveAttribute("data-maximized");
    await expect(page.locator("#workspace")).toHaveCSS("visibility", "visible");
    await expect(page.locator("#attachments")).toContainText("sample.png");
    assert.deepEqual(await page.evaluate(() => window.clipboardCalls), []);
    assert.deepEqual(modelRequests, []);
    if (popout) {
      // A press that began in the parent cannot append to a different draft on release.
      await edit.dispatchEvent("pointerdown", { button: 0, isPrimary: true, pointerType: "mouse" });
      await add.dispatchEvent("pointerdown", { button: 0, isPrimary: true, pointerType: "mouse" });
      await page.evaluate(({ main, side }) => {
        history.pushState(null, "", "?view=session&thread=" + main + "&side=" + side);
        dispatchEvent(new PopStateEvent("popstate"));
      }, { main, side });
      await expect(page.getByRole("button", { name: "Back to main", exact: true })).toBeVisible();
      await expect(chat).toHaveValue("");
      await expect(edit).toBeHidden();
      await chat.fill("Side note.");
      await add.dispatchEvent("click", { detail: 1 });
      await expect(chat).toHaveValue("Side note.");
      await hit(add);
      await expect(chat).toHaveValue("Side note.\n\n" + fenced(secondLine));
      await edit.dispatchEvent("click", { detail: 1 });
      await expect(chat).toHaveValue("Side note.\n\n" + fenced(secondLine));
      await hit(panel.getByRole("button", { name: "Read terminal output" }));
      await expect(readerAdd.locator("bdi")).toHaveText("Notes");
      await expect(readerAdd).toBeEnabled();
      await readerAdd.dispatchEvent("pointerdown", { button: 0, isPrimary: true, pointerType: "mouse" });
      await readerField.press("Escape");
      await hit(page.getByRole("button", { name: "Back to main", exact: true }));
      await expect(chat).toHaveValue(expected);
      await hit(panel.getByRole("button", { name: "Read terminal output" }));
      await expect(readerAdd.locator("bdi")).toHaveText("Sample");
      await readerAdd.dispatchEvent("click", { detail: 1 });
      await expect(reader).toBeVisible();
      await expect(chat).toHaveValue(expected);
      await readerField.press("Escape");
    } else {
      const visit = id => page.evaluate(thread => {
        history.pushState(null, "", "?thread=" + thread);
        dispatchEvent(new PopStateEvent("popstate"));
      }, id);
      await visit(other);
      await expect(chat).toBeDisabled();
      await expect(add).toBeHidden();
      await expect(edit).toBeHidden();
      await add.evaluate(button => button.click());
      await hit(panel.getByRole("button", { name: "Read terminal output" }));
      await expect(readerField).toBeFocused();
      await expect(readerAdd).toBeHidden();
      await readerField.press("Escape");
      await visit(main);
      await expect(chat).toHaveValue(expected);
    }

    await query.press("Escape");
    await hit(panel.locator("#terminal-split"));
    await expect(rows(2)).toContainText("Second shell");
    await expect(add).toBeHidden();
    await search("Second shell");
    send(shells[1].peer, { method: "web/terminal/exit", params: { exitCode: 7 } });
    await expect(panel.locator("#terminal-status")).toContainText("code 7");
    await hit(add);
    expected += "\n\n" + fenced("Second shell");
    await expect(chat).toHaveValue(expected);
    await expect(chat).toBeFocused();
    assert.deepEqual(shells[1].writes, []);
    const beforeLast = expected.slice(0, -("\n\n" + fenced("Second shell")).length);
    await chat.press("Control+z");
    await expect(chat).toHaveValue(beforeLast);
    await chat.press("Control+Shift+z");
    await expect(chat).toHaveValue(expected);
    await hit(page.getByRole("button", { name: "Remove sample.png" }));
    await hit(add);
    await chat.press("Control+z");
    await expect(chat).toHaveValue(expected);
    await expect(page.locator("#attachments")).toBeHidden();
    await hit(page.getByRole("button", { name: "Undo removal" }));
    await expect(page.locator("#attachments")).toContainText("sample.png");
    if (!touch) {
      // Test the full frame limit without laying out a 16 MiB line of text.
      await chat.evaluate(e => { e.hidden = true; e.value = "x".repeat(16 * 1024 * 1024 - 1); });
      await hit(add);
      await expect(page.locator("#notice")).toContainText("exceed the message size limit");
      assert.equal(await chat.evaluate(e => e.value.length), 16 * 1024 * 1024 - 1);
      await chat.evaluate((e, original) => { e.value = original; e.hidden = false; }, expected);
    }
    await chat.fill("A later edit");
    await expect(edit).toBeHidden();
    await edit.evaluate(button => button.click());
    await expect(chat).toHaveValue("A later edit");
    assert.equal(shells[0].writes.join(""), writes);
    assert.deepEqual(modelRequests, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, { width: 1280, height: 800, touch: false, popout: false });
    await check(browser, { width: 320, height: 400, touch: true, popout: true });
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

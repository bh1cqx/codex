const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [session, other] = [1, 2].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const remote = "https://images.invalid/example.png";
const local = "/project/local.png";
const recording = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==";

async function verify(browser, phone) {
  const ctx = await browser.newContext({
    viewport: { width: phone ? 320 : 1360, height: phone ? 720 : 840 },
    hasTouch: phone,
    isMobile: phone,
  });
  ctx.setDefaultTimeout(6000);
  const hit = (node) => (phone ? node.tap() : node.click());
  const requests = [],
    errors = [],
    calls = [];
  let peer,
    readOnly = false;
  try {
    const p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    await ctx.route(/^https?:\/\//, (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    const images = await p.evaluate(() =>
      [
        [1920, 860, "#176564"],
        [660, 1800, "#bc5139"],
        [18, 12, "#212121"],
      ].map(([w, h, color]) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const g = c.getContext("2d");
        g.fillStyle = color;
        g.fillRect(0, 0, w, h);
        g.fillStyle = "#eff3ec";
        g.fillRect(w / 4, h / 4, w / 2, h / 2);
        return c.toDataURL("image/png");
      }),
    );
    function user(id, content) {
      return { id, type: "userMessage", content };
    }
    const pictureTurn = {
      id: "pictures",
      status: "completed",
      items: [
        user("attachments", [
          { type: "text", text: "Review the two recorded images." },
          { type: "image", url: images[0] },
          { type: "image", url: images[1] },
          { type: "localImage", path: local },
          { type: "image", url: remote },
          { type: "image", fileId: "recorded-file-reference" },
          { type: "audio", url: recording },
          { type: "audio", fileId: "uploaded-recording" },
          { type: "audio", url: "https://audio.invalid/voice.wav" },
          { type: "audio", url: "data:text/html;base64,PGgxPkhlbGxvPC9oMT4=" },
          { type: "image", url: "data:image/svg+xml;base64,PHN2Zy8+" },
          { type: "image", url: "data:image/png;base64,broken" },
        ]),
      ],
    };
    const padding = Array.from({ length: 22 }, (_, i) => ({
      id: "turn-" + i,
      status: "completed",
      items: [
        user("prompt-" + i, [{ type: "text", text: "Conversation note " + i }]),
        {
          id: "reply-" + i,
          type: "agentMessage",
          text: "The next step is ready for review.",
        },
      ],
    }));
    const turns = [
      ...padding.slice(0, 10),
      pictureTurn,
      ...padding.slice(10),
      {
        id: "small",
        status: "completed",
        items: [user("tiny", [{ type: "image", url: images[2] }])],
      },
    ];
    await fixture([session, other], (q) => {
      calls.push(q.method);
      const send = (result) =>
        q.peer.send(JSON.stringify({ id: q.id, result }));
      if (q.method === "web/preferences/get" && phone) {
        send({ colorScheme: "dark", palette: "aurora", mobileFontSizes: { other: 24 } });
      } else if (q.method === "thread/resume" || q.method === "thread/read") {
        peer = q.peer;
        send({
          thread: {
            id: q.params.threadId,
            name: "Recorded images",
            status: { type: "idle" },
            historyMode: "paginated",
            ephemeral: false,
            canAcceptDirectInput: !readOnly,
            cwd: "/project",
          },
          initialTurnsPage: {
            data: q.params.threadId === session ? turns.toReversed() : [],
            nextCursor: null,
          },
        });
      } else return false;
      return true;
    })(ctx);
    ctx.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/local-file/"))
        requests.push(r.url());
    });
    await ctx.route(origin + "/local-file/preview", (route) => {
      assert.equal(route.request().postDataJSON().path, local);
      return route.fulfill({
        json: {
          path: local,
          name: "local.png",
          kind: "image",
          dataUrl: images[2],
        },
      });
    });
    const article = p.locator('[data-item-id="attachments"]'),
      viewer = p.locator("#recorded-image");
    const thumbnail = (i) =>
      article.getByRole("button", {
        name: `Open attached image ${i} of 3`,
        exact: true,
      });
    const scroll = () => p.locator("#history").evaluate((n) => n.scrollTop);
    async function center(button) {
      await button.scrollIntoViewIfNeeded();
      await button.evaluate((n) =>
        n.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      await p.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
    }
    async function assertImage(i, w, h, streamReply = false) {
      await viewer.waitFor();
      const img = viewer.getByRole("img", {
        name: `Attached image ${i} of 2`,
        exact: true,
      });
      await img.waitFor();
      await img.evaluate((n) => n.decode());
      assert(
        await viewer
          .getByRole("button", { name: "Close", exact: true })
          .evaluate((n) => n === document.activeElement),
      );
      assert.equal(await img.getAttribute("src"), images[i - 1]);
      const rect = await img.boundingBox(),
        pane = await p.locator("#recorded-image-area").boundingBox();
      assert(Math.abs((rect.width * h) / w - rect.height) <= 1);
      assert(rect.width <= pane.width + 1 && rect.height <= pane.height + 1);
      assert(
        rect.width > 420 || rect.height > 240 || (phone && rect.width >= 300),
      );
      assert(
        await viewer
          .getByRole("button", { name: "Close", exact: true })
          .isVisible(),
      );
      await hit(
        viewer.getByRole("button", { name: "Actual size", exact: true }),
      );
      const natural = await img.boundingBox();
      assert.deepEqual(
        await img.evaluate((n) => [n.naturalWidth, n.naturalHeight]),
        [w, h],
      );
      assert(
        Math.abs(natural.width - w) < 0.5 && Math.abs(natural.height - h) < 0.5,
      );
      const pan = await p.locator("#recorded-image-area").evaluate((n) => {
        n.scrollTo(n.scrollWidth, n.scrollHeight);
        return [
          n.scrollLeft,
          n.scrollTop,
          n.scrollWidth,
          n.scrollHeight,
          n.clientWidth,
          n.clientHeight,
        ];
      });
      assert(pan[0] > 0 || pan[1] > 0);
      assert(Math.abs(pan[0] + pan[4] - pan[2]) <= 1);
      assert(Math.abs(pan[1] + pan[5] - pan[3]) <= 1);
      assert(natural.width <= pan[2] + 1 && natural.height <= pan[3] + 1);
      if (streamReply) {
        const priorTop = await scroll();
        const deliver = (method, params) =>
          peer.send(
            JSON.stringify({
              method,
              params: { threadId: session, ...params },
            }),
          );
        deliver("turn/started", {
          turn: { id: "live-turn", status: "inProgress", items: [] },
        });
        deliver("item/started", {
          turnId: "live-turn",
          item: { id: "live-reply", type: "agentMessage", text: "" },
        });
        deliver("item/agentMessage/delta", {
          turnId: "live-turn",
          itemId: "live-reply",
          delta: "The second check is running.",
        });
        await p
          .locator('[data-item-id="live-reply"]')
          .getByText("The second check is running.", { exact: true })
          .waitFor({ state: "attached" });
        await p.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        assert(await viewer.isVisible());
        assert.equal(await img.getAttribute("src"), images[i - 1]);
        const after = await p
          .locator("#recorded-image-area")
          .evaluate((n) => [n.scrollLeft, n.scrollTop]);
        assert(
          Math.abs(after[0] - pan[0]) <= 1 && Math.abs(after[1] - pan[1]) <= 1,
        );
        assert(Math.abs((await scroll()) - priorTop) <= 1);
      }
      await hit(
        viewer.getByRole("button", { name: "Fit to screen", exact: true }),
      );
      assert.equal(
        await p
          .locator("#recorded-image-area")
          .evaluate((n) => n.scrollTop + n.scrollLeft),
        0,
      );
    }
    await p.goto(origin + "/#token=fixture");
    await hit(p.locator(`.session-row[data-thread-id="${session}"]`));
    await article.waitFor();
    const player = article.locator("audio");
    assert.equal(await player.count(), 1);
    assert.deepEqual(await player.evaluate(a => [a.src, a.controls, a.paused, a.preload]),
      [recording, true, true, "none"]);
    const download = article.getByRole("link", { name: "Download recording 1" });
    assert.equal(await download.getAttribute("href"), recording);
    assert.equal(await download.getAttribute("download"), "recording-1.wav");
    assert(await article.getByText(/uploaded-recording/).isVisible());
    assert(await article.getByText(/audio\.invalid/).isVisible());
    const link = article.getByRole("link", { name: local, exact: true });
    assert.equal(
      new URL(await link.getAttribute("href")).searchParams.get("file"),
      local,
    );
    assert(await article.getByText(remote, { exact: false }).isVisible());
    assert(
      await article
        .getByText("recorded-file-reference", { exact: false })
        .isVisible(),
    );
    assert.equal(
      await article
        .locator('img[src^="https:"], img[src^="data:image/svg"]')
        .count(),
      0,
    );
    await p.locator("#message").fill("Keep this draft.");
    const start = p.url();
    await article.evaluate((n) =>
      n.scrollIntoView({ block: "center", behavior: "instant" }),
    );
    for (const [i, w, h] of [
      [1, 1920, 860],
      [2, 660, 1800],
    ]) {
      const open = thumbnail(i);
      await open.waitFor();
      await center(open);
      const top = await scroll();
      assert(top > 0);
      if (i === 1 && !phone) await open.press("Space");
      else await hit(open);
      await assertImage(i, w, h, i === 1);
      if (i === 1) await p.keyboard.press("Escape");
      else
        await hit(viewer.getByRole("button", { name: "Close", exact: true }));
      await viewer.waitFor({ state: "hidden" });
      assert(await open.evaluate((n) => n === document.activeElement));
      assert(Math.abs((await scroll()) - top) <= 1);
      assert.equal(p.url(), start);
      assert.equal(
        await p.locator("#message").inputValue(),
        "Keep this draft.",
      );
      assert.equal(await viewer.locator("img").getAttribute("src"), null);
    }
    const previous = viewer.getByRole("button", { name: "Previous image" });
    const next = viewer.getByRole("button", { name: "Next image" });
    await center(thumbnail(1));
    const readerTop = await scroll();
    await hit(thumbnail(1));
    await next.waitFor();
    assert(await previous.isDisabled());
    assert(await next.isEnabled());
    if (phone) {
      const title = p.locator("#recorded-image-title");
      assert.equal(await title.evaluate(n => getComputedStyle(n).fontSize), "24px");
      assert(await title.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
      for (const control of [previous, next, viewer.getByRole("button", { name: "Actual size" }), viewer.getByRole("button", { name: "Close" })]) {
        const bounds = await control.boundingBox();
        assert(bounds.width >= 44 && bounds.height >= 44);
        assert(bounds.x >= 0 && bounds.x + bounds.width <= 321);
      }
      await next.tap();
    } else {
      await p.keyboard.press("ArrowLeft");
      assert.equal(await viewer.locator("img").getAttribute("src"), images[0]);
      await p.keyboard.press("ArrowRight");
    }
    await viewer.getByRole("img", { name: "Attached image 2 of 2" }).waitFor();
    assert.equal(await viewer.locator("img").getAttribute("src"), images[1]);
    assert(await previous.isEnabled());
    assert(await next.isDisabled());
    if (!phone) {
      const size = viewer.getByRole("button", { name: "Actual size", exact: true });
      await size.focus();
      await p.keyboard.press("ArrowLeft");
      await viewer.getByRole("img", { name: "Attached image 1 of 2" }).waitFor();
      assert(await size.evaluate(n => n === document.activeElement));
      await p.keyboard.press("ArrowRight");
      await viewer.getByRole("img", { name: "Attached image 2 of 2" }).waitFor();
    }
    await previous.focus();
    await p.keyboard.press("Enter");
    await viewer.getByRole("img", { name: "Attached image 1 of 2" }).waitFor();
    assert(await previous.evaluate(n => n === document.activeElement));
    await hit(viewer.getByRole("button", { name: "Actual size" }));
    await p.keyboard.press("ArrowRight");
    const area = p.locator("#recorded-image-area");
    await p.waitForFunction(() => document.getElementById("recorded-image-area").scrollLeft > 0);
    assert.equal(await viewer.locator("img").getAttribute("src"), images[0]);
    await hit(next);
    await viewer.getByRole("img", { name: "Attached image 2 of 2" }).waitFor();
    assert.equal(await area.getAttribute("data-actual-size"), null);
    assert.equal(await area.evaluate(n => n.scrollLeft + n.scrollTop), 0);
    await p.keyboard.press("Escape");
    assert(await thumbnail(2).evaluate(n => n === document.activeElement));
    assert(Math.abs((await scroll()) - readerTop) <= 1);
    const broken = article.locator('img[src="data:image/png;base64,broken"]');
    await broken.evaluate((n) => {
      n.loading = "eager";
    });
    await p.waitForFunction(() => {
      const img = document.querySelector(
        '[data-item-id="attachments"] img[src$=",broken"]',
      );
      return img?.complete && !img.naturalWidth && !img.closest("button");
    });
    assert.deepEqual(requests, []);
    await hit(link);
    const filePreview = p.locator("#file-preview");
    await filePreview.locator(".preview-image").waitFor();
    assert.equal(new URL(p.url()).searchParams.get("file"), local);
    assert(await viewer.isHidden());
    await p.keyboard.press("Escape");
    await filePreview.waitFor({ state: "hidden" });
    const tiny = p
      .locator('[data-item-id="tiny"]')
      .getByRole("button", { name: "Open attached image", exact: true });
    await tiny.press("Enter");
    await viewer.waitFor();
    await viewer.locator("img").evaluate((n) => n.decode());
    assert(await p.locator("#recorded-image-size").isHidden());
    assert(await previous.isHidden());
    assert(await next.isHidden());
    await p.keyboard.press("ArrowLeft");
    assert.equal(await viewer.locator("img").getAttribute("src"), images[2]);
    assert.deepEqual(
      await viewer
        .locator("img")
        .evaluate((n) => [n.offsetWidth, n.offsetHeight]),
      [18, 12],
    );
    await p.keyboard.press("Escape");

    const stale = await thumbnail(1).elementHandle();
    await hit(thumbnail(1));
    await viewer.waitFor();
    await p.goBack();
    await viewer.waitFor({ state: "hidden" });
    await hit(p.locator(`.session-row[data-thread-id="${other}"]`));
    await stale.evaluate((n) => n.click());
    assert(await viewer.isHidden());
    assert.equal(await viewer.locator("img").getAttribute("src"), null);
    readOnly = true;
    await p.goto(origin + "/?thread=" + session + "#token=fixture");
    const staleAccount = await thumbnail(2).elementHandle();
    await hit(thumbnail(2));
    await assertImage(2, 660, 1800);
    await hit(previous);
    await viewer.getByRole("img", { name: "Attached image 1 of 2" }).waitFor();
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await viewer.waitFor({ state: "hidden" });
    await staleAccount.evaluate((n) => n.click());
    assert(await viewer.isHidden());
    assert.equal(await viewer.locator("img").getAttribute("src"), null);
    assert.deepEqual(requests, [origin + "/local-file/preview"]);
    assert.deepEqual(
      calls.filter((m) =>
        [
          "turn/start",
          "turn/steer",
          "thread/start",
          "thread/queue/add",
          "web/preferences/set",
          "web/preferences/update",
          "thread/readState/update",
          "web/catalog/readState/update",
        ].includes(m),
      ),
      [],
    );
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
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
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

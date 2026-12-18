const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const first = "Two measurements\n12 and 24";
const last = "The chart shows both samples.";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC";
const firstWav =
  "UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==";
const secondWav =
  "UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAADSBA==";
const opaque = Buffer.from("fixture media bytes").toString("base64");
const malformed = "YQ===";
const remoteAudio = "https://media.invalid/recording.wav";
const structured = { samples: [12, 24] };
const jsonText = '{ "samples": [12, 24] }';
const call = {
  id: "chart",
  type: "mcpToolCall",
  server: "reports",
  tool: "chart",
  status: "completed",
  arguments: { period: "morning" },
  result: {
    content: [
      { type: "text", text: first },
      {
        type: "image",
        mimeType: "IMAGE/PNG",
        data: `DATA:IMAGE/PNG;BASE64,${png}`,
      },
      { type: "audio", mimeType: "audio/wav", data: firstWav },
      { type: "audio", mimeType: "audio/flac", data: opaque },
      { type: "audio", mimeType: "audio/ogg", data: malformed },
      {
        type: "audio",
        mimeType: "audio/mpeg",
        data: `data:audio/wav;base64,${firstWav}`,
      },
      { type: "image", mimeType: "image/svg+xml", data: opaque },
      {
        type: "audio",
        mimeType: "audio/vnd.wave",
        data: `DATA:AUDIO/VND.WAVE;BASE64,${secondWav}`,
      },
      { type: "text", text: last },
    ],
    structuredContent: structured,
  },
};
const dynamic = {
  id: "dynamic",
  type: "dynamicToolCall",
  tool: "chart",
  arguments: { period: "morning" },
  status: "completed",
  success: true,
  contentItems: [
    { type: "inputText", text: first },
    { type: "inputImage", imageUrl: `data:image/png;base64,${png}` },
    { type: "inputAudio", audioUrl: `data:audio/wav;base64,${secondWav}` },
    { type: "inputAudio", audioUrl: `data:audio/flac;base64,${opaque}` },
    { type: "inputAudio", audioUrl: `data:image/png;base64,${png}` },
    { type: "inputAudio", audioUrl: `data:audio/ogg;base64,${malformed}` },
    { type: "inputAudio", audioUrl: remoteAudio },
    { type: "inputImage", imageUrl: `data:image/svg+xml;base64,${opaque}` },
    {
      type: "inputAudio",
      audioUrl: `data:audio/wave;codecs=pcm;base64,${firstWav}`,
    },
    { type: "inputText", text: jsonText },
  ],
};
const failure = {
  ...dynamic,
  id: "failed-chart",
  status: "failed",
  success: false,
  contentItems: [{ type: "inputText", text: "No samples.\nTry another date." }],
};

async function checkRecordings(page, result, clips, touch) {
  const players = result.locator("audio");
  assert.equal(await players.count(), clips.length);
  assert.equal(await result.getByRole("link").count(), clips.length);
  const text = await result.innerText();
  for (const [index, clip] of clips.entries()) {
    const number = index + 1;
    const player = players.nth(index);
    assert(await player.isVisible());
    assert.equal(await player.getAttribute("preload"), "none");
    const playback = await player.evaluate(async (audio) => {
      audio.muted = true;
      await audio.play();
      return {
        src: audio.currentSrc,
        duration: audio.duration,
        controls: audio.controls,
      };
    });
    assert(playback.controls && playback.duration > 0);
    assert.match(playback.src, /^data:audio\/wav;/);
    const link = result.getByRole("link", {
      name: `Download recording ${number}`,
      exact: true,
    });
    assert.equal(await link.evaluate((anchor) => anchor.href), playback.src);
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      touch ? link.tap() : link.click(),
    ]);
    assert.equal(file.suggestedFilename(), `recording-${number}.wav`);
    assert.deepEqual(
      await readFile(await file.path()),
      Buffer.from(clip, "base64"),
    );
    assert(!text.includes(clip));
  }
}

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 844 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await fixture([threadId], ({ method, peer, id }) => {
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id,
          result: {
            thread: { id: threadId, name: "Chart", status: { type: "idle" } },
            initialTurnsPage: {
              data: [call, dynamic, failure].map((item) => ({
                id: `turn-${item.id}`,
                status: "completed",
                items: [item],
              })),
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const row = page.locator('details[data-item-id="chart"]');
    const summary = row.locator("summary");
    await summary.waitFor();
    assert.equal(await row.locator("img, audio").count(), 0);
    if (touch) await summary.tap();
    else await summary.click();
    const body = row.locator(".tool-content");
    await body.waitFor();
    const text = await body.innerText();
    assert(text.includes(first), "MCP text blocks must preserve real newlines");
    assert(text.includes(last));
    assert(!text.includes(png) && !text.includes(opaque));

    const image = body.getByRole("img");
    assert.equal(await image.count(), 1);
    const lines = await image.evaluate(async (img) => {
      await img.decode();
      const range = new Range();
      range.selectNodeContents(img.closest(".tool-content"));
      range.setEndBefore(img);
      return { before: range.toString(), width: img.naturalWidth };
    });
    assert.equal(lines.width, 1);
    assert(lines.before.includes(first) && !lines.before.includes(last));
    const mcpMedia = text.slice(text.indexOf(first), text.indexOf(last));
    assert(mcpMedia.includes("Returned audio (audio/flac)"));
    assert(mcpMedia.includes("Returned audio (audio/ogg)"));
    assert(!text.includes(malformed));
    assert(mcpMedia.includes("Returned audio (audio/mpeg)"));
    assert(mcpMedia.includes("Returned image (image/svg+xml)"));
    await checkRecordings(page, body, [firstWav, secondWav], touch);
    const fields = body.locator("pre").filter({ hasText: '"samples"' });
    const selected = await fields.evaluate((pre) => {
      const range = new Range();
      range.selectNodeContents(pre);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return getSelection().toString();
    });
    assert.deepEqual(JSON.parse(selected), structured);
    if (!touch && browser.browserType().name() === "chromium") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.keyboard.press("Control+c");
      await page.waitForFunction(
        async (s) => (await navigator.clipboard.readText()) === s,
        selected,
      );
    }
    const dynamicRow = page.locator('details[data-item-id="dynamic"]');
    await dynamicRow.locator("summary").click();
    const result = dynamicRow.locator(".tool-content");
    const visible = await result.innerText();
    assert(
      visible.includes(first),
      "Dynamic tool output must preserve multiline text",
    );
    assert(
      visible.includes(jsonText) &&
        !visible.includes(png) &&
        !visible.includes(opaque),
    );
    const media = visible.slice(
      visible.indexOf(first),
      visible.indexOf(jsonText),
    );
    assert(media.includes("Returned audio (audio/flac)"));
    assert(media.includes("Returned audio (image/png)"));
    assert(media.includes("Returned audio (audio/ogg)"));
    assert(media.split("\n").includes("Returned audio"));
    assert(!visible.includes(malformed) && !visible.includes(remoteAudio));
    assert(media.includes("Returned image (image/svg+xml)"));
    await checkRecordings(page, result, [secondWav, firstWav], touch);
    const raster = result.getByRole("img");
    assert.equal(await raster.count(), 1);
    assert.equal(
      await raster.evaluate(async (img) => {
        await img.decode();
        return img.naturalWidth;
      }),
      1,
    );
    const failedRow = page.locator('details[data-item-id="failed-chart"]');
    await failedRow.locator("summary").click();
    const failed = failedRow.locator(".tool-content");
    await failed.getByText("Error", { exact: true }).waitFor();
    assert((await failed.innerText()).includes(failure.contentItems[0].text));
  } finally {
    await context.close();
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

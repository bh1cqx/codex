import { activateOnEnterRelease } from "./terminal-panel.js";
import { MAX_TERMINAL_FILE_REFERENCE_LENGTH, terminalFileReference } from "./diff.js";
import { downloadTextFile, installDialogMenu, isCompositionKey, lineStartOffsets, literalSearchRanges, lowerBound, matchingLineRanges } from "./navigation.js";

function terminalOutputSnapshot(session, bellRow, terminalLineText) {
  const { term } = session;
  // A full-screen terminal program can temporarily cover a marked line in normal scrollback.
  const buffer = bellRow >= 0 ? term.buffer.normal : term.buffer.active;
  const selection = bellRow === undefined ? term.getSelectionPosition() : null;
  const cursorLine = buffer.baseY + buffer.cursorY;
  const parts = [];
  const folders = [], commands = [], reportedRows = new Map(), commandOffsets = new Map();
  if (buffer.type === "normal") {
    for (const { marker, locations } of session.directoryReports ?? [])
      if (!marker.isDisposed) reportedRows.set(marker.line, locations);
    for (const command of session.commands) {
      for (const point of [command.start, command.output, command.end]) {
        if (point && !point.marker.isDisposed) commandOffsets.set(point.marker.line, {});
      }
    }
  }
  let length = 0, used = 0, viewport = 0, start, end, logicalStart = 0, lineReports;
  let bellStart, bellEnd;
  function finishReports() {
    if (!lineReports) return;
    for (const location of lineReports)
      folders.push({ offset: Math.min(length, logicalStart + location.offset), folder: location.folder });
    lineReports = undefined;
  }
  // xterm reports columns in cells. Textarea positions count UTF-16 code units.
  const textOffset = (line, text, x) => Math.min(text.length, line.translateToString(false, 0, x).length);
  let next = buffer.getLine(0), commandLine;
  for (let y = 0; y < buffer.length; y++) {
    const line = next;
    next = buffer.getLine(y + 1);
    if (y && !line.isWrapped) {
      finishReports();
      parts.push("\n");
      length++;
      logicalStart = length;
    }
    const text = terminalLineText(line, next);
    if (!y || !line.isWrapped || commandOffsets.has(y)) {
      commandLine = commandOffsets.get(y);
      if (commandLine) commandLine.start = length;
    }
    if (reportedRows.has(y)) lineReports = reportedRows.get(y);
    if (y === buffer.viewportY) viewport = length;
    if (selection?.start.y === y) start = length + textOffset(line, text, selection.start.x);
    if (selection?.end.y === y) end = length + textOffset(line, text, selection.end.x);
    parts.push(text);
    length += text.length;
    if (commandLine) commandLine.end = length;
    if (y === bellRow) bellStart = logicalStart;
    if (logicalStart === bellStart) bellEnd = length;
    if (text || y <= cursorLine) used = length;
  }
  finishReports();
  const text = parts.join("").slice(0, used);
  const position = point => {
    const line = commandOffsets.get(point.marker.line);
    return line ? Math.min(line.start + point.offset, line.end) : NaN;
  };
  if (buffer.type === "normal") {
    for (const command of session.commands) {
      if (!command.output) continue;
      const start = position(command.start), output = position(command.output);
      let end = command.end ? position(command.end) : used;
      if (!(start < output && output <= end && end <= used)) continue;
      // The prompt at the start of the next line owns the separating newline.
      if (text[end - 1] === "\n") end--;
      const label = text.slice(start, output).trim().replace(/\s+/g, " ");
      if (label) commands.push({ start, end, label, exitCode: command.exitCode });
    }
  }
  if (bellRow !== undefined)
    return { text, start: Math.min(bellStart ?? used, used), end: Math.min(bellEnd ?? used, used), folders, commands };
  // A rectangular terminal selection can skip cells between its endpoints.
  if (start !== undefined && end > start && end <= used &&
      text.slice(start, end).replaceAll("\u00a0", " ") === term.getSelection().replaceAll("\r\n", "\n"))
    return { text, start, end, folders, commands };
  const caret = buffer.viewportY === buffer.baseY ? used : Math.min(viewport, used);
  return { text, start: caret, end: caret, folders, commands };
}

function installOutputFind(dialog, field, { current, prepare, reveal, changed, matchesChanged, installFindOption }) {
  const byId = id => document.getElementById(id);
  const toggle = byId("terminal-output-find-toggle"), form = byId("terminal-output-find");
  const query = byId("terminal-output-query"), count = byId("terminal-output-find-count");
  const previous = byId("terminal-output-prev"), next = byId("terminal-output-next");
  const matchCase = byId("terminal-output-find-case"), wholeWords = byId("terminal-output-find-words");
  const perLine = byId("terminal-output-find-per-line");
  const result = byId("terminal-output-result"), before = byId("terminal-output-before");
  const word = byId("terminal-output-word"), after = byId("terminal-output-after");
  let search;
  function clearExcerpt() {
    before.textContent = word.textContent = after.textContent = "";
  }
  function matchCount() {
    const n = search.offsets.length;
    if (search.perLine) return n === 1 ? "1 line" : n + " lines";
    return n === 1 ? "1 match" : n + " matches";
  }
  function selectMatch(index) {
    const { text, offsets, ends, lines } = search, start = offsets[index], end = ends[index];
    const matched = text.slice(start, end);
    const line = lowerBound(lines, start + 1) - 1;
    const lineStart = lines[line], lineEnd = (lines[line + 1] ?? text.length + 1) - 1;
    search.match = { index, start, end };
    count.textContent = (index + 1) + " of " + (search.perLine ? matchCount() : offsets.length) + " · Line " + (line + 1);
    // A textarea's selection is invisible while the search input has focus.
    const prefix = text.slice(Math.max(lineStart, start - 96), start).replace(/^[\uDC00-\uDFFF]/u, "");
    const suffix = text.slice(end, Math.min(lineEnd, end + 96)).replace(/[\uD800-\uDBFF]$/u, "");
    before.textContent = (start - lineStart > 96 ? "…" : "") + prefix;
    word.textContent = matched;
    after.textContent = suffix + (lineEnd - end > 96 ? "…" : "");
    // Keep the two reading positions when comparing adjacent matches.
    const last = search.position?.start === start ? search.position : search.previous;
    const style = getComputedStyle(field);
    if (last?.start === start && field.clientWidth === last.width && field.clientHeight === last.height &&
        field.scrollHeight === last.scrollHeight && style.font === last.font && style.lineHeight === last.lineHeight) {
      field.setSelectionRange(start, end);
      field.scrollTop = last.top;
    } else {
      reveal(text, start, end);
      search.previous = search.position;
      search.position = {
        start, top: field.scrollTop, width: field.clientWidth, height: field.clientHeight,
        scrollHeight: field.scrollHeight, font: style.font, lineHeight: style.lineHeight,
      };
    }
    changed();
  }
  function searchText() {
    if (!search || search.composing) return;
    search.perLine = perLine.getAttribute("aria-pressed") === "true";
    const anchor = search.perLine
      ? search.lines[lowerBound(search.lines, field.selectionStart + 1) - 1]
      : field.selectionStart;
    const { starts: offsets, ends } = literalSearchRanges(search.text, query.value, {
      caseSensitive: matchCase.getAttribute("aria-pressed") === "true",
      wholeWords: wholeWords.getAttribute("aria-pressed") === "true",
    }, search.perLine ? search.lines : undefined);
    search.ends = ends;
    search.offsets = offsets;
    search.match = null;
    matchesChanged(offsets);
    previous.disabled = next.disabled = !offsets.length;
    result.hidden = !query.value;
    if (offsets.length) {
      const index = lowerBound(offsets, anchor);
      selectMatch(index === offsets.length ? 0 : index);
    } else {
      count.textContent = query.value ? (search.perLine ? "No matching lines" : "No matches") : "";
      clearExcerpt();
      const { start, end, direction, top, left } = search.original;
      field.setSelectionRange(start, end, direction);
      field.scrollTop = top;
      field.scrollLeft = left;
      changed();
    }
  }
  function step(delta) {
    if (!search?.offsets.length || search.composing) return;
    const { offsets, match } = search;
    let index;
    if (match && field.selectionStart === match.start && field.selectionEnd === match.end)
      index = (match.index + delta + offsets.length) % offsets.length;
    else if (delta > 0) {
      index = lowerBound(offsets, field.selectionEnd);
      if (index === offsets.length) index = 0;
    } else {
      index = lowerBound(offsets, field.selectionStart) - 1;
      if (index < 0) index = offsets.length - 1;
    }
    selectMatch(index);
  }
  function selectionChanged() {
    const match = search?.match;
    if (match && (field.selectionStart !== match.start || field.selectionEnd !== match.end)) {
      search.match = null;
      count.textContent = matchCount();
      clearExcerpt();
    }
  }
  function close(focus = false) {
    if (!search) return false;
    search = undefined;
    form.hidden = result.hidden = true;
    matchCase.setAttribute("aria-pressed", "false");
    wholeWords.setAttribute("aria-pressed", "false");
    perLine.setAttribute("aria-pressed", "false");
    previous.disabled = next.disabled = true;
    query.value = count.textContent = "";
    clearExcerpt();
    toggle.setAttribute("aria-expanded", "false");
    matchesChanged(null);
    if (focus && dialog.open) field.focus({ preventScroll: true });
    return true;
  }
  function open() {
    if (!dialog.open || !current() || !field.value) return;
    if (!search) prepare();
    if (!search || (document.activeElement === field && !search.match && field.selectionStart !== field.selectionEnd)) {
      const text = field.value, start = field.selectionStart, end = field.selectionEnd;
      const original = { start, end, direction: field.selectionDirection, top: field.scrollTop, left: field.scrollLeft };
      const selected = text.slice(start, end);
      search = { text, original, lines: current().lines, offsets: [], match: null };
      query.value = selected.includes("\n") ? "" : selected;
      form.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      searchText();
    }
    query.focus({ preventScroll: true });
    query.select();
  }
  activateOnEnterRelease(toggle, () => search ? close(true) : open(), () => search ?? current());
  for (const option of [matchCase, wholeWords, perLine])
    installFindOption(option, () => search?.composing ? null : search, searchText);
  const owner = () => search?.match ?? search?.offsets;
  activateOnEnterRelease(previous, () => step(-1), owner);
  activateOnEnterRelease(next, () => step(1), owner);
  query.oninput = searchText;
  query.addEventListener("compositionstart", () => { if (search) search.composing = true; });
  query.addEventListener("compositionend", () => { if (search) { search.composing = false; searchText(); } });
  form.onsubmit = event => { event.preventDefault(); step(1); };
  dialog.addEventListener("keydown", event => {
    if (event.defaultPrevented || isCompositionKey(event) || search?.composing || event.altKey) return;
    if (event.ctrlKey !== event.metaKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) open();
    } else if (!event.ctrlKey && !event.metaKey) {
      if (event.key === "Escape" && (search || event.repeat)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close(true);
      } else if (search && (event.key === "F3" || (event.target === query && event.key === "Enter"))) {
        event.preventDefault();
        event.stopPropagation();
        step(event.shiftKey ? -1 : 1);
      }
    }
  });
  return { close, selectionChanged, toggle };
}

export function installOutputReader({ currentDraft, copyText, addToDraft, files, terminalLineText, installFindOption }) {
  if (!document.getElementById("terminal-output-dialog")) document.body.insertAdjacentHTML("beforeend", `
    <dialog id="terminal-output-dialog" aria-labelledby="terminal-output-title">
      <div class="terminal-output-heading">
        <h2 id="terminal-output-title">Terminal output</h2>
        <button id="terminal-output-file" type="button" class="secondary" aria-haspopup="dialog"
          aria-controls="file-preview terminal-file-dialog" hidden>Open file</button>
        <button id="terminal-output-find-toggle" type="button" class="secondary" aria-label="Find in terminal output"
          aria-expanded="false" aria-controls="terminal-output-find" aria-keyshortcuts="Control+f Meta+f"
          title="Find in terminal output (Ctrl+F or ⌘F)">Find</button>
        <div class="terminal-output-download">
          <button id="terminal-output-download" type="button" class="secondary" aria-label="Download terminal output"
            aria-haspopup="menu" aria-expanded="false" aria-controls="terminal-output-download-menu" title="Download terminal output">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
            <span>Download</span>
          </button>
          <div id="terminal-output-download-menu" class="context-menu" popover="manual" role="menu" aria-label="Download terminal output" hidden>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-all">All output</button>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-selection" disabled>Selection</button>
            <button type="button" role="menuitem" tabindex="-1" id="terminal-download-matches" hidden>Matching lines</button>
          </div>
        </div>
      </div>
      <form id="terminal-output-find" role="search" aria-label="Search terminal output" hidden>
        <div class="terminal-output-search-controls">
          <input id="terminal-output-query" class="answer-field" type="search" aria-label="Find text in terminal output"
            aria-describedby="terminal-output-find-count" placeholder="Find in output" autocomplete="off" spellcheck="false"/>
          <button id="terminal-output-find-case" class="secondary" type="button" aria-label="Match case"
            aria-pressed="false" title="Match case">Aa</button>
          <button id="terminal-output-find-words" class="secondary" type="button" aria-pressed="false">Whole words</button>
          <button id="terminal-output-find-per-line" class="secondary" type="button" aria-pressed="false"
            aria-label="One match per line" title="One match per line">Per line</button>
          <button id="terminal-output-prev" class="secondary" type="button" aria-label="Previous output match"
            title="Previous match (Shift+Enter)" disabled><svg class="icon" aria-hidden="true"><use href="#arrow-up"/></svg></button>
          <button id="terminal-output-next" class="secondary" type="button" aria-label="Next output match"
            title="Next match (Enter)" disabled><svg class="icon" aria-hidden="true"><use href="#arrow-down"/></svg></button>
        </div>
        <div id="terminal-output-result" hidden>
          <output id="terminal-output-find-count" for="terminal-output-query" aria-live="polite" aria-atomic="true"></output>
          <span class="terminal-output-excerpt">
            <span class="terminal-output-prefix" dir="rtl"><bdi id="terminal-output-before"></bdi></span><mark id="terminal-output-word" dir="auto"></mark><bdi id="terminal-output-after"></bdi>
          </span>
        </div>
      </form>
      <label for="terminal-output-text">Output from <bdi id="terminal-output-name"></bdi></label>
      <select id="terminal-output-command" aria-label="Select command and output" hidden></select>
      <textarea id="terminal-output-text" class="answer-field" aria-describedby="terminal-output-hint"
        readonly autofocus spellcheck="false"></textarea>
      <p id="terminal-output-hint" role="status" hidden></p>
      <form id="terminal-output-numbers" aria-label="Select numbered output lines" hidden>
        <label>From<input id="terminal-output-from" class="answer-field" type="number" inputmode="numeric"
          min="1" step="1" aria-label="From line number" aria-describedby="terminal-output-bounds" required/></label>
        <label>Through<input id="terminal-output-through" class="answer-field" type="number" inputmode="numeric"
          min="1" step="1" aria-label="Through line number (optional)" aria-describedby="terminal-output-bounds" placeholder="Optional"/></label>
        <button id="terminal-output-go" class="secondary" type="submit" disabled>Go</button>
        <span id="terminal-output-bounds"></span>
      </form>
      <p id="terminal-output-draft-error" class="dialog-error" role="alert" hidden></p>
      <div class="actions">
        <button id="terminal-output-range" type="button" class="secondary" aria-pressed="false" aria-label="Select lines"
          aria-keyshortcuts="Control+g Meta+g" aria-controls="terminal-output-numbers"
          title="Select lines by position or number (Ctrl+G or ⌘G)"><span class="terminal-output-wide-label">Select </span>lines</button>
        <button id="terminal-output-copy" type="button" class="primary"><span>Copy all</span><span>Copy<span class="terminal-output-wide-label"> selection</span></span></button>
        <button id="terminal-output-add-draft" type="button" class="secondary" aria-controls="message" hidden disabled>
          <span>Add to draft</span><span><bdi></bdi><small hidden></small></span>
        </button>
        <button id="terminal-output-close" type="button" class="secondary">Close</button>
      </div>
    </dialog>
  `);
  const outputDialog = document.getElementById("terminal-output-dialog");
  const outputName = document.getElementById("terminal-output-name");
  const outputField = document.getElementById("terminal-output-text");
  const outputCopy = document.getElementById("terminal-output-copy");
  const commandSelect = document.getElementById("terminal-output-command");
  const outputRange = document.getElementById("terminal-output-range");
  const outputHint = document.getElementById("terminal-output-hint");
  const numbers = document.getElementById("terminal-output-numbers"), from = document.getElementById("terminal-output-from");
  const through = document.getElementById("terminal-output-through"), go = document.getElementById("terminal-output-go");
  const bounds = document.getElementById("terminal-output-bounds");
  const draftButton = document.getElementById("terminal-output-add-draft");
  const draftName = draftButton.querySelector("bdi"), draftId = draftButton.querySelector("small");
  const draftError = document.getElementById("terminal-output-draft-error");
  const fileButton = document.getElementById("terminal-output-file");
  const download = document.getElementById("terminal-output-download");
  const menu = document.getElementById("terminal-output-download-menu");
  const allOutput = document.getElementById("terminal-download-all");
  const selection = document.getElementById("terminal-download-selection");
  const matchingLines = document.getElementById("terminal-download-matches");
  let reading, matchOffsets;
  const find = installOutputFind(outputDialog, outputField, {
    current: () => reading, reveal: positionOutput, changed: updateOutputCopy, installFindOption,
    prepare: () => { if (reading.range) setLineSelectionMode(false, true); },
    matchesChanged(offsets) {
      matchOffsets = offsets?.length ? offsets : null;
      if (!matchOffsets && document.activeElement === matchingLines) allOutput.focus({ preventScroll: true });
      matchingLines.hidden = !matchOffsets;
    },
  });
  function selectedFile() {
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (!reading || !files || !outputDialog.open || reading.range || start === end ||
        end - start > MAX_TERMINAL_FILE_REFERENCE_LENGTH) return null;
    if (reading.file?.start !== start || reading.file.end !== end) {
      const selection = outputField.value.slice(start, end), text = selection.trim();
      reading.file = { start, end, text, offset: start + selection.indexOf(text), target: terminalFileReference(text) };
    }
    return reading.file.target ? reading.file : null;
  }
  activateOnEnterRelease(fileButton, () => {
    const file = selectedFile();
    if (!file) return;
    files.show(file, {
      session: reading.session,
      reported: reading.folders.findLast(report => report.offset <= file.offset)?.folder,
      current: () => selectedFile() === file,
      chosen: reading.folderChoices?.get(file.offset),
      remember: base => (reading.folderChoices ??= new Map()).set(file.offset, base),
    });
  }, selectedFile);
  function draftAction() {
    const target = currentDraft();
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (!reading || !outputDialog.open || !target || !addToDraft || reading.range || start === end) return null;
    const previous = reading.draftAction;
    if (previous?.target !== target || previous.start !== start || previous.end !== end)
      reading.draftAction = { target, start, end };
    return reading.draftAction;
  }
  function updateDraft() {
    const target = reading && addToDraft && currentDraft();
    const focused = document.activeElement === draftButton;
    draftButton.hidden = !target;
    const name = target?.name ?? "";
    const duplicate = name && name === reading?.ownerTitle && reading.session.threadId !== target.id;
    const tail = duplicate ? target.id.slice(-8) : "";
    if (draftName.textContent !== name || draftId.textContent !== tail) {
      draftName.textContent = name;
      draftId.textContent = tail;
      draftId.hidden = !tail;
      if (name) draftButton.title = "Add selected output to the draft for " + name + (duplicate ? " (" + target.id + ")" : "");
      else draftButton.removeAttribute("title");
    }
    const action = draftAction();
    draftButton.disabled = !action;
    if (!draftError.hidden && reading?.failedAction !== action) {
      draftError.hidden = true;
      draftError.textContent = "";
    }
    if (focused && !action && outputDialog.open) outputField.focus({ preventScroll: true });
  }
  const closeDownloads = installDialogMenu(download, menu, {
    activate: activateOnEnterRelease, owner: () => reading, first: () => allOutput,
  });
  function downloadOwner() { return !menu.hidden && outputDialog.open && reading; }
  function selectedDownload() {
    const action = downloadOwner() && copyAction();
    return action && action.start !== action.end ? action : null;
  }
  function matchingDownload() {
    return downloadOwner() && matchOffsets;
  }
  function saveOutput(text, suffix = "") {
    const name = "terminal-" + reading.session.number + suffix + ".txt";
    downloadTextFile(text, name, "text/plain;charset=utf-8");
    closeDownloads(true);
  }
  activateOnEnterRelease(allOutput, () => {
    if (downloadOwner()) saveOutput(outputField.value);
  }, downloadOwner);
  activateOnEnterRelease(selection, () => {
    const action = selectedDownload();
    if (action) saveOutput(outputField.value.slice(action.start, action.end), "-selection");
  }, selectedDownload);
  activateOnEnterRelease(matchingLines, () => {
    const offsets = matchingDownload();
    if (!offsets) return;
    const text = outputField.value, parts = [];
    for (const [start, end] of matchingLineRanges(text, offsets))
      parts.push(text.slice(start, end));
    saveOutput(parts.join(""), "-matching-lines");
  }, matchingDownload);
  function updateOutputCopy() {
    find.selectionChanged();
    const command = reading?.commands[commandSelect.value];
    if (command && (outputField.selectionStart !== command.start || outputField.selectionEnd !== command.end))
      commandSelect.selectedIndex = 0;
    const selected = Boolean(reading?.range) || outputField.selectionStart !== outputField.selectionEnd;
    selection.disabled = !reading || Boolean(reading.range) || !selected;
    if (!menu.hidden && selection.disabled && document.activeElement === selection) allOutput.focus({ preventScroll: true });
    outputCopy.toggleAttribute("data-selection", selected);
    outputCopy.setAttribute("aria-label", selected ? "Copy selection" : "Copy all");
    outputCopy.disabled = !outputField.value || Boolean(reading?.range);
    updateDraft();
    fileButton.hidden = !selectedFile();
  }
  function setLineSelectionMode(selecting, restore = false) {
    if (selecting) {
      find.close();
      reading.range = {
        start: outputField.selectionStart, end: outputField.selectionEnd,
        direction: outputField.selectionDirection, top: outputField.scrollTop, left: outputField.scrollLeft,
      };
    } else {
      const saved = reading.range;
      if (restore && saved) {
        outputField.setSelectionRange(saved.start, saved.end, saved.direction);
        outputField.scrollTop = saved.top;
        outputField.scrollLeft = saved.left;
      }
      reading.range = undefined;
    }
    outputRange.setAttribute("aria-pressed", String(selecting));
    outputHint.hidden = !selecting;
    if (selecting) updateLineHint();
    else outputHint.textContent = "";
    numbers.hidden = !selecting;
    from.value = through.value = "";
    from.removeAttribute("aria-invalid");
    through.removeAttribute("aria-invalid");
    go.disabled = true;
    if (selecting) {
      from.max = through.max = String(reading.lines.length);
      bounds.textContent = "Lines 1–" + reading.lines.length;
    } else bounds.textContent = "";
    updateOutputCopy();
  }
  function numberedLine(input) {
    const value = input.valueAsNumber;
    const valid = /^\d+$/.test(input.value) && Number.isSafeInteger(value) && value >= 1 && value <= reading.lines.length;
    if (!valid && (input.value || input.validity.badInput)) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    return valid ? value : null;
  }
  function updateNumbers(event) {
    const range = reading?.range;
    if (!range) return;
    const first = numberedLine(from), end = numberedLine(through);
    const last = through.value || through.validity.badInput ? end : first;
    if (first && last) {
      if (range.numbered?.first !== first || range.numbered.last !== last) range.numbered = { first, last };
    } else range.numbered = null;
    go.disabled = !range.numbered;
    if (event?.target === from) {
      range.firstLine = first;
      updateLineHint(first);
    }
  }
  function updateLineHint(first) {
    outputHint.textContent = first ? "Choose the last line, or use the arrow keys and press Enter."
      : "Choose the first line, or use the arrow keys and press Enter.";
  }
  function selectOutputLines(first, last, reveal) {
    const text = outputField.value, lines = reading.lines;
    let start = lines[Math.min(first, last) - 1];
    let end = (lines[Math.max(first, last)] ?? text.length + 1) - 1;
    // A blank line consists of its newline. The last blank line follows one.
    if (start === end) {
      if (end < text.length) end++;
      else if (start) start--;
    }
    const direction = last < first ? "backward" : "forward";
    if (reveal) positionOutput(text, start, end, direction);
    else outputField.setSelectionRange(start, end, direction);
    setLineSelectionMode(false);
    outputField.focus({ preventScroll: true });
  }
  function goToNumberedLines() {
    const action = reading?.range?.numbered;
    if (action) selectOutputLines(action.first, action.last, true);
  }
  numbers.oninput = updateNumbers;
  activateOnEnterRelease(go, goToNumberedLines, () => reading?.range?.numbered);
  // A stale press rejected by the button must not submit the newly edited range.
  go.addEventListener("click", event => event.preventDefault());
  numbers.onsubmit = event => { event.preventDefault(); goToNumberedLines(); };
  outputDialog.addEventListener("keydown", event => {
    if (!reading || !outputField.value || event.ctrlKey === event.metaKey || event.altKey || event.shiftKey ||
        isCompositionKey(event) || event.key.toLowerCase() !== "g") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (!reading.range) setLineSelectionMode(true);
    from.focus({ preventScroll: true });
    from.select();
  });
  function chooseOutputLine() {
    const range = reading?.range;
    if (!range) return;
    const caret = outputField.selectionStart;
    const line = lowerBound(reading.lines, caret + 1);
    if (!range.firstLine) {
      range.firstLine = line;
      from.value = String(line);
      updateNumbers();
      updateLineHint(line);
      return;
    }
    selectOutputLines(range.firstLine, line, false);
  }
  function closeOutput(restoreFocus = false) {
    const returnFocus = reading?.returnFocus, parentDialog = reading?.parentDialog, searchFocus = reading?.searchFocus;
    closeDownloads();
    find.close();
    if (reading?.range) setLineSelectionMode(false);
    if (reading) files?.close(reading.session);
    reading = undefined;
    commandSelect.replaceChildren();
    outputField.value = "";
    outputName.textContent = "";
    outputName.removeAttribute("title");
    if (outputDialog.open) outputDialog.close();
    updateDraft();
    // A catalog refresh can remove the row that opened the native dialog.
    const focused = document.activeElement;
    const canRestore = parentDialog?.open
      ? focused === document.body || parentDialog.contains(focused)
      : !document.querySelector("dialog[open]") && (focused === document.body || outputDialog.contains(focused));
    if (restoreFocus && returnFocus && canRestore) returnFocus()?.focus({ preventScroll: true });
    if (restoreFocus && searchFocus && document.activeElement === searchFocus.field && searchFocus.field.value === searchFocus.value)
      searchFocus.field.setSelectionRange(...searchFocus.selection);
  }
  function positionOutput(text, start, end, direction) {
    let top = 0;
    if (start > 0 && start < text.length) {
      const bounds = outputField.createValueRange?.(start, start).getBoundingClientRect();
      if (bounds?.height) {
        const bottom = bounds.bottom - outputField.getBoundingClientRect().top + outputField.scrollTop;
        if (bottom > outputField.clientHeight) top = bottom - outputField.clientHeight / 2;
      } else {
        // Measure the soft-wrapped prefix when the field cannot report its caret bounds.
        outputField.value = text.slice(0, start);
        if (outputField.scrollHeight > outputField.clientHeight) top = outputField.scrollHeight - outputField.clientHeight / 2;
        outputField.value = text;
      }
    }
    outputField.setSelectionRange(start, end, direction);
    outputField.scrollTop = start === text.length ? outputField.scrollHeight : top;
  }
  function readOutput(session, { ownerTitle, returnFocus, bellRow, parentDialog, closeParent } = {}) {
    if (!session?.term || outputDialog.open) return;
    const { text, start, end, folders, commands } = terminalOutputSnapshot(session, bellRow, terminalLineText);
    const lines = lineStartOffsets(text);
    const field = document.activeElement;
    const searchFocus = field instanceof HTMLInputElement && field.type === "search"
      ? { field, value: field.value, selection: [field.selectionStart, field.selectionEnd, field.selectionDirection] } : null;
    reading = { session, returnFocus, ownerTitle, folders, commands, lines, parentDialog, closeParent, searchFocus };
    commandSelect.hidden = !commands.length;
    if (commands.length) {
      const failed = document.createElement("optgroup");
      failed.label = "Failed commands";
      const others = document.createDocumentFragment();
      for (const [index, { label, exitCode }] of commands.entries()) {
        const group = exitCode > 0 ? failed : others;
        const status = exitCode === undefined ? "No exit status" : `Exit ${exitCode}`;
        group.append(new Option(`${status} · ${label}`, String(index)));
      }
      commandSelect.replaceChildren(new Option("Select command…", ""));
      if (failed.childElementCount) commandSelect.append(failed);
      commandSelect.append(others);
    }
    setLineSelectionMode(false);
    outputRange.disabled = !text;
    find.toggle.disabled = !text;
    outputName.textContent = session.caption.textContent;
    if (ownerTitle) {
      const owner = document.createElement("bdi");
      owner.textContent = ownerTitle;
      outputName.append(" · ", owner);
      outputName.title = outputName.textContent;
    }
    outputField.value = text;
    outputDialog.showModal();
    outputField.focus({ preventScroll: true });
    positionOutput(text, start, end);
    updateOutputCopy();
    return true;
  }
  commandSelect.onchange = () => {
    const command = reading?.commands[commandSelect.value];
    if (!command) return;
    find.close();
    if (reading.range) setLineSelectionMode(false);
    positionOutput(outputField.value, command.start, command.end, "forward");
    outputField.focus({ preventScroll: true });
    updateOutputCopy();
  };
  activateOnEnterRelease(draftButton, () => {
    const action = draftAction();
    if (!action) return;
    const owner = reading;
    addToDraft(action.target.id, outputField.value.slice(action.start, action.end), {
      beforeFocus: () => { closeOutput(); owner.closeParent?.(); },
      onError(error) {
        if (reading !== owner || !outputDialog.open) return;
        reading.failedAction = action;
        draftError.textContent = error.message || String(error);
        draftError.hidden = false;
      },
    });
  }, draftAction);
  activateOnEnterRelease(document.getElementById("terminal-output-close"), () => closeOutput(true), () => reading);
  activateOnEnterRelease(outputRange, () => {
    if (!reading) return;
    setLineSelectionMode(!reading.range, true);
    outputField.focus({ preventScroll: true });
  }, () => reading);
  outputField.addEventListener("click", chooseOutputLine);
  outputField.addEventListener("keydown", event => {
    if (!reading?.range || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (!event.repeat) chooseOutputLine();
      return;
    }
    // Read-only fields can scroll on arrow keys without moving the native caret.
    const text = outputField.value, caret = outputField.selectionStart;
    let next;
    if (event.key === "Home" || (event.metaKey && event.key === "ArrowUp")) next = 0;
    else if (event.key === "End" || (event.metaKey && event.key === "ArrowDown")) next = text.length;
    else if (event.key === "ArrowUp") {
      const previous = text.lastIndexOf("\n", Math.max(0, caret - 1));
      next = previous > 0 ? text.lastIndexOf("\n", previous - 1) + 1 : 0;
    } else if (event.key === "ArrowDown") {
      const newline = text.indexOf("\n", caret);
      next = newline < 0 ? text.length : newline + 1;
    } else return;
    event.preventDefault();
    positionOutput(text, next, next);
  });
  outputDialog.addEventListener("cancel", event => {
    if (!menu.hidden) { event.preventDefault(); closeDownloads(true); return; }
    if (find.close(true)) { event.preventDefault(); return; }
    if (!reading?.range) return;
    event.preventDefault();
    setLineSelectionMode(false, true);
    outputField.focus({ preventScroll: true });
  });
  outputDialog.onclose = () => { if (!outputDialog.open) closeOutput(true); };
  outputField.onselect = updateOutputCopy;
  document.addEventListener("selectionchange", () => { if (outputDialog.open) updateOutputCopy(); });
  function copyAction() {
    if (!reading || reading.range || !outputDialog.open || !outputField.value) return null;
    const start = outputField.selectionStart, end = outputField.selectionEnd;
    if (reading.copyAction?.start !== start || reading.copyAction.end !== end) reading.copyAction = { start, end };
    return reading.copyAction;
  }
  activateOnEnterRelease(outputCopy, () => {
    const action = copyAction();
    if (!action) return;
    const { start, end } = action;
    const selected = start !== end;
    const text = selected ? outputField.value.slice(start, end) : outputField.value;
    if (text) void copyText(text, selected ? "Terminal selection copied" : "Terminal output copied",
      "Copy terminal output", true, () => copyAction() === action);
  }, copyAction);
  return {
    open: readOutput,
    updateDraft,
    close(session) {
      if (reading && (!session || reading.session === session)) closeOutput();
      else files?.close(session);
    },
  };
}

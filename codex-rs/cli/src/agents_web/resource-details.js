import {
  buildResourceCards, displayReading, isCompositionKey, localTimeLabel, readingNames, resourceBytes,
  resourceDetailWindow, resourceElement, resourceNumber, resourceReading, resourceText, sampleTime,
} from "./navigation.js";

function resourceInspector(chart, keys, rate, mount, caption, index, claim) {
  const readout = resourceElement("span", "resource-sample");
  readout.dir = "auto";
  readout.hidden = true;
  caption.prepend(readout);
  const marker = document.createElementNS(chart.namespaceURI, "line");
  marker.setAttribute("y1", "0");
  marker.setAttribute("y2", "32");
  marker.setAttribute("vector-effect", "non-scaling-stroke");
  marker.setAttribute("visibility", "hidden");
  chart.append(marker);
  chart.setAttribute("role", "slider");
  const rangeDescription = resourceElement("span", "sr-only");
  rangeDescription.id = `resource-range-${index}-${keys[0]}`;
  caption.append(rangeDescription);
  chart.setAttribute("aria-describedby", `resource-inspection-help ${rangeDescription.id}`);
  chart.setAttribute("aria-label", [mount, keys.map((k) => readingNames[k]).join(" and ")].filter(Boolean).join(" · "));
  chart.setAttribute("aria-valuemin", "0");
  chart.removeAttribute("aria-hidden");
  let samples = [], interval, selected, press;
  function place() {
    const view = chart.closest("#dialog-body")?.getBoundingClientRect();
    if (!view || readout.hidden) return;
    const box = chart.getBoundingClientRect();
    readout.style.visibility = box.bottom < view.top || box.top > view.bottom ? "hidden" : "";
    const height = readout.offsetHeight, below = box.bottom + 3;
    const top = below + height <= view.bottom ? below : box.top - 3 - height;
    readout.style.top = `${Math.max(view.top, Math.min(top, view.bottom - height)) - caption.getBoundingClientRect().top}px`;
  }
  function sync() {
    const i = samples.findIndex((sample) => sample.atMs === selected);
    const sample = samples[i] ?? samples.at(-1);
    if (i < 0) selected = undefined;
    const label = sample && `${sampleTime(sample.atMs)} · ${keys.map((key) =>
      `${readingNames[key]} ${resourceReading(sample, key, mount, rate, true)}`).join(" · ")}`;
    chart.setAttribute("tabindex", samples.length ? "0" : "-1");
    chart.setAttribute("aria-disabled", String(!samples.length));
    chart.setAttribute("aria-valuemax", String(Math.max(0, samples.length - 1)));
    chart.setAttribute("aria-valuenow", String(i < 0 ? Math.max(0, samples.length - 1) : i));
    chart.setAttribute("aria-valuetext", label || "No samples");
    resourceText(readout, i < 0 ? "" : label);
    readout.hidden = i < 0;
    place();
    marker.setAttribute("visibility", i < 0 ? "hidden" : "visible");
    if (i >= 0) {
      const x = 100 * (1 - (samples.at(-1).atMs - selected) / resourceDetailWindow);
      marker.setAttribute("x1", x);
      marker.setAttribute("x2", x);
    }
  }
  function clear() { select(undefined); }
  function select(at) {
    if (at === selected) return;
    if (at !== undefined) claim(clear, place);
    selected = at;
    sync();
  }
  function point(x) {
    const box = chart.getBoundingClientRect();
    if (!samples.length || !box.width || x < box.left || x > box.right) return;
    const at = samples.at(-1).atMs + ((x - box.left) / box.width - 1) * resourceDetailWindow;
    const nearest = samples.reduce((best, s) => Math.abs(s.atMs - at) < Math.abs(best.atMs - at) ? s : best);
    // A tap in an unsampled gap must not borrow a value from its far edge.
    select(Math.abs(nearest.atMs - at) <= interval * 0.75 ? nearest.atMs : undefined);
  }
  chart.onfocus = () => {
    if (!press && selected === undefined && chart.matches(":focus-visible")) select(samples.at(-1)?.atMs);
  };
  chart.onblur = clear;
  chart.onkeydown = (event) => {
    if (!samples.length || isCompositionKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = samples.length - 1;
    let next = samples.findIndex((s) => s.atMs === selected);
    if (next < 0) next = last;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown": next--; break;
      case "ArrowRight":
      case "ArrowUp": next++; break;
      case "Home": next = 0; break;
      case "End": next = last; break;
      default: return;
    }
    event.preventDefault();
    select(samples[Math.max(0, Math.min(next, last))].atMs);
  };
  chart.onpointerdown = (event) => {
    if (event.isPrimary && event.button === 0)
      press = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  chart.onpointermove = (event) => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) press = null;
    if (event.pointerType === "mouse" && !event.buttons) {
      point(event.clientX);
    }
  };
  chart.onpointerleave = (event) => {
    if (event.pointerType === "mouse") {
      if (document.activeElement !== chart) clear();
    }
  };
  chart.onpointercancel = () => { press = null; };
  chart.onpointerup = (event) => {
    const start = press;
    press = null;
    if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 6) {
      if (samples.length) chart.focus({ preventScroll: true });
      point(event.clientX);
    }
  };
  return (points, cadence, reset, ranges) => {
    samples = points;
    interval = cadence;
    resourceText(rangeDescription, `Past 3 minutes. ${ranges.join(". ")}`);
    if (reset) {
      selected = undefined;
      press = null;
    }
    sync();
  };
}

const processMetrics = [
  { key: "cpu", label: "CPU", fields: ["cpuPercent"], sampleLabels: ["CPU"] },
  { key: "memory", label: "Memory", fields: ["memoryBytes"], sampleLabels: ["Resident memory"] },
  { key: "network", label: "Network", fields: ["networkRxBytesPerSec", "networkTxBytesPerSec"], directions: ["Rx", "Tx"], sampleLabels: ["TCP received", "TCP sent"] },
  { key: "disk", label: "Disk", fields: ["diskReadBytesPerSec", "diskWriteBytesPerSec"], directions: ["Read", "Write"], sampleLabels: ["Disk read", "Disk written"] },
];

function setProcessReading(output, key, field, reading) {
  const raw = resourceNumber(reading[field]);
  const partial = key === "network" && reading.networkPartial === true;
  const value = partial && raw === 0 ? null : raw;
  const text = key === "memory" ? resourceBytes(value) ?? "—" : displayReading(value, key !== "cpu");
  const atLeast = partial && value !== null;
  resourceText(output, atLeast ? `≥${text}` : text);
  if (value === null || atLeast) {
    const description = atLeast ? `At least ${text}` : "Unavailable";
    output.title = description;
    output.setAttribute("role", "img");
    output.setAttribute("aria-label", description);
  } else {
    output.removeAttribute("title");
    output.removeAttribute("role");
    output.removeAttribute("aria-label");
  }
}

function processTable(pane, onDemand) {
  const controls = resourceElement("div", "process-controls");
  const sortLabel = resourceElement("label", "", "Rank by");
  const sort = resourceElement("select");
  sort.id = "resource-process-sort";
  for (const { key, label } of processMetrics) sort.add(new Option(label, key));
  sortLabel.append(sort);
  const filter = resourceElement("input");
  filter.type = "search";
  filter.id = "resource-process-filter";
  filter.placeholder = "Name or PID";
  filter.setAttribute("aria-label", "Filter by name or PID");
  filter.onkeydown = (event) => {
    if (event.key === "Enter") event.preventDefault();
  };
  const pause = resourceElement("button", "secondary", "Pause updates");
  pause.type = "button";
  controls.append(sortLabel, pause, filter);

  const message = resourceElement("p", "process-status");
  message.setAttribute("role", "status");
  const count = resourceElement("span");
  const time = resourceElement("time");
  const summary = resourceElement("p", "process-summary");
  summary.append(count, time);
  const coverage = resourceElement("p", "process-coverage");
  const table = resourceElement("table", "process-table");
  table.setAttribute("aria-label", "Process rankings");
  const header = table.createTHead().insertRow();
  function heading(text) {
    const cell = resourceElement("th", "", text);
    cell.scope = "col";
    header.append(cell);
    return cell;
  }
  heading("#").setAttribute("aria-label", "Rank");
  heading("Process");
  const columns = processMetrics.map(({ key, label }) => {
    const cell = heading("");
    cell.dataset.processMetric = key;
    const rank = resourceElement("button", "process-rank", label);
    rank.type = "button";
    rank.setAttribute("aria-label", `Rank by ${label}`);
    rank.onclick = () => {
      if (sort.value === key) return;
      sort.value = key;
      changed();
    };
    const arrow = resourceElement("span", "process-sort-arrow", "↓");
    arrow.setAttribute("aria-hidden", "true");
    rank.append(arrow);
    cell.append(rank, resourceElement("span", "process-rank-label", label));
    if (key === "network") cell.title = "TCP connections observed across samples";
    if (key === "cpu") cell.title = "100% equals one CPU core";
    return cell;
  });
  const rows = table.createTBody();
  pane.append(controls, message, summary, coverage, table);
  let paused = false, lastSnapshot, pendingSnapshot, sampleDialog, pressingProcess;
  function focusReading(reading) {
    const index = lastSnapshot?.rows.findIndex(r => r.pid === reading.pid && r.name === reading.name);
    const target = rows.rows[index]?.cells[1].firstElementChild ?? (paused ? pause : sort);
    if (document.activeElement !== target) target.focus();
  }
  function inspect(row) {
    const snapshot = lastSnapshot;
    const reading = snapshot?.rows[row.sectionRowIndex];
    if (sampleDialog || !reading || !pane.closest("dialog[open]")) return;
    const dialog = resourceElement("dialog", "process-sample");
    dialog.setAttribute("aria-label", `Process sample for ${reading.name}, PID ${reading.pid}`);
    const name = resourceElement("h2");
    name.tabIndex = -1;
    name.autofocus = true;
    name.append(resourceElement("bdi", "", reading.name));
    const sampledAt = new Date(snapshot.sampledAtMs);
    const stamp = resourceElement("time", "", `Sampled ${sampledAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}`);
    stamp.dateTime = sampledAt.toISOString();
    const values = resourceElement("dl");
    processMetrics.forEach(({ key, fields, sampleLabels }) => {
      fields.forEach((field, i) => {
        const definition = resourceElement("dd");
        const value = resourceElement("span");
        setProcessReading(value, key, field, reading);
        definition.append(value);
        values.append(resourceElement("dt", "", sampleLabels[i]), definition);
      });
    });
    const back = resourceElement("button", "secondary", "Back to rankings");
    back.type = "button";
    dialog.append(name, resourceElement("p", "", `PID ${reading.pid}`), stamp, values);
    if (snapshot.networkScope !== "tcp") dialog.append(resourceElement("p", "", "Per-process network rates are unavailable."));
    else if (reading.networkPartial) dialog.append(resourceElement("p", "", "≥ marks a lower bound when TCP connections change."));
    dialog.append(back);
    function dismiss() {
      if (sampleDialog !== dialog) return;
      sampleDialog = null;
      dialog.close();
      dialog.remove();
      focusReading(reading);
    }
    back.onclick = dismiss;
    dialog.onclose = dismiss;
    dialog.oncancel = event => {
      event.preventDefault();
      dismiss();
    };
    sampleDialog = dialog;
    pane.append(dialog);
    dialog.showModal();
  }
  function setPaused(value) {
    paused = value;
    pendingSnapshot = null;
    message.classList.toggle("sr-only", paused);
    resourceText(pause, paused ? "Resume updates" : "Pause updates");
    sort.disabled = filter.disabled = paused;
    for (const cell of columns) cell.firstElementChild.disabled = paused;
  }
  pause.onclick = () => {
    if (pause.getAttribute("aria-disabled") === "true") return;
    setPaused(!paused);
    if (paused) {
      resourceText(message, "Updates paused. Resume to change the rank or filter.");
      message.hidden = false;
      const sampledAt = new Date(lastSnapshot.sampledAtMs);
      resourceText(time, `Sampled ${sampledAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}`);
    }
    onDemand?.();
  };
  function selectingRows() {
    const selection = document.getSelection();
    return selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(rows);
  }
  function flushPending() {
    if (pendingSnapshot && !pressingProcess && !selectingRows()) render(pendingSnapshot);
  }
  function releasePress() {
    pressingProcess = false;
    flushPending();
  }
  document.addEventListener("selectionchange", flushPending);
  document.addEventListener("pointercancel", releasePress);
  window.addEventListener("blur", releasePress);
  document.addEventListener("pointerup", () => {
    // The click must read the row that received the press.
    if (pressingProcess) setTimeout(releasePress, 0);
  });
  function request() {
    const query = filter.value.trim();
    return [...query].length <= 128 ? { sort: sort.value, query, paused } : null;
  }
  function render(snapshot, error) {
    if (lastSnapshot === snapshot && !error && snapshot) return;
    if (!snapshot) pressingProcess = false;
    if (!snapshot && !error && sampleDialog) {
      const dialog = sampleDialog;
      sampleDialog = null;
      dialog.close();
      dialog.remove();
    }
    if (snapshot?.supported && !error && !pane.hidden && (pressingProcess || selectingRows())) {
      pendingSnapshot = snapshot;
      if (!pressingProcess) {
        resourceText(message, "Updates paused while text is selected.");
        message.hidden = false;
      }
      return;
    }
    pendingSnapshot = null;
    const focusedButton = document.activeElement?.closest(".process-inspect");
    const focusedReading = focusedButton && lastSnapshot?.rows[focusedButton.closest("tr").sectionRowIndex];
    if (paused) setPaused(false);
    lastSnapshot = snapshot;
    pane.dataset.sort = sort.value;
    for (const cell of columns) {
      if (cell.dataset.processMetric === sort.value) cell.setAttribute("aria-sort", "descending");
      else cell.removeAttribute("aria-sort");
    }
    const valid = request();
    const readings = valid && snapshot?.supported && !error ? snapshot.rows : [];
    pause.setAttribute("aria-disabled", String(!readings.length));
    const ranking = processMetrics.find(({ key }) => key === sort.value);
    const filtered = !!filter.value.trim();
    let status = "";
    if (!valid) status = "Use 128 characters or fewer.";
    else if (error) status = "Process readings unavailable.";
    else if (!snapshot) status = "Loading processes…";
    else if (!snapshot.supported) status = "Process readings unavailable on this host.";
    else if (filtered && !snapshot.matchedCount) status = "No matching processes.";
    else if (snapshot.warmingUp) status = "Collecting initial rate readings…";
    else if (!readings.length) status = snapshot.matchedCount
      ? `${ranking.label} readings unavailable for these processes.`
      : "No processes reported.";
    resourceText(message, status);
    message.hidden = !status;
    table.hidden = !readings.length && !header.contains(document.activeElement);
    summary.hidden = !readings.length;
    resourceText(count, readings.length
      ? `${readings.length} of ${filtered ? snapshot.matchedCount : snapshot.processCount} ${filtered ? "matches" : "processes"}` : "");
    if (readings.length) {
      const sampledAt = new Date(snapshot.sampledAtMs);
      time.dateTime = sampledAt.toISOString();
      resourceText(time, `Updated ${localTimeLabel(sampledAt, undefined, true)}`);
    } else {
      time.removeAttribute("datetime");
      resourceText(time, "");
    }
    let context = "";
    if (snapshot?.supported && !error && valid) {
      if (sort.value === "cpu") context = "100% equals one CPU core.";
      if (sort.value === "network" && snapshot.matchedCount) context = snapshot.networkScope === "tcp"
        ? "TCP connections observed across samples. ≥ marks a lower bound."
        : "Per-process network rates are unavailable.";
    }
    resourceText(coverage, context);
    coverage.hidden = !context;
    while (rows.rows.length > readings.length) rows.deleteRow(-1);
    const scores = readings.map(row => {
      const values = ranking.fields.map((field) => resourceNumber(row[field]));
      if (values.includes(null) && !(ranking.key === "network" && row.networkPartial)) return 0;
      return values.reduce((sum, value) => sum + (value ?? 0), 0);
    });
    const peak = Math.max(0, ...scores);
    for (const [index, reading] of readings.entries()) {
      let row = rows.rows[index];
      if (!row) {
        row = rows.insertRow();
        row.insertCell().textContent = String(index + 1);
        const identity = resourceElement("th", "process-identity");
        identity.scope = "row";
        const inspectButton = resourceElement("button", "process-inspect");
        inspectButton.type = "button";
        inspectButton.setAttribute("aria-haspopup", "dialog");
        inspectButton.onpointerdown = event => { pressingProcess = event.isPrimary && event.button === 0; };
        inspectButton.onclick = () => {
          if (row.isConnected) inspect(row);
          releasePress();
        };
        inspectButton.append(resourceElement("bdi"));
        identity.append(inspectButton, resourceElement("small"));
        row.append(identity);
        for (const { key, directions } of processMetrics) {
          const cell = row.insertCell();
          cell.dataset.processMetric = key;
          for (const direction of directions ?? [""]) {
            const pair = resourceElement("span", "process-reading");
            if (direction) {
              const prefix = resourceElement("small", "", direction);
              const longName = { Rx: "Received", Tx: "Sent" }[direction];
              if (longName) {
                prefix.title = longName;
                prefix.replaceChildren(resourceElement("span", "sr-only", longName));
                const short = resourceElement("span", "", direction);
                short.setAttribute("aria-hidden", "true");
                prefix.append(short);
              }
              pair.append(prefix);
            }
            pair.append(resourceElement("span"));
            cell.append(pair);
          }
        }
      }
      const identity = row.cells[1];
      const inspectButton = identity.firstElementChild;
      identity.setAttribute("aria-label", `${reading.name}, PID ${reading.pid}`);
      resourceText(inspectButton.firstElementChild, reading.name);
      inspectButton.setAttribute("aria-label", `View metrics for ${reading.name}, PID ${reading.pid}`);
      inspectButton.title = reading.name;
      resourceText(identity.lastElementChild, `PID ${reading.pid}`);
      row.dataset.pid = String(reading.pid);
      row.style.setProperty("--process-share", `${peak ? 100 * scores[index] / peak : 0}%`);
      for (const [i, { key, fields }] of processMetrics.entries()) {
        const cell = row.cells[i + 2];
        fields.forEach((field, j) => setProcessReading(cell.children[j].lastElementChild, key, field, reading));
      }
    }
    if (focusedReading && !pane.hidden && pane.closest("dialog[open]")) focusReading(focusedReading);
  }
  function changed() {
    render(null);
    onDemand?.();
  }
  sort.onchange = changed;
  filter.oninput = changed;
  function reset() {
    filter.value = "";
    sort.value = "cpu";
    render(null);
  }
  reset();
  return { render, reset, request };
}

export function installResourceDetails(processDemandChanged) {
  const detail = resourceElement("div", "resource-details");
  detail.id = "resource-details";
  const note = resourceElement("p", "resource-note");
  const grid = resourceElement("div", "resource-grid");
  const help = resourceElement("p", "sr-only", "Use Left and Right to read earlier and later samples. Home and End select the first and latest samples.");
  help.id = "resource-inspection-help";
  const overview = resourceElement("section");
  overview.id = "resource-overview";
  overview.append(note, help, grid);
  const processPane = resourceElement("section", "process-pane");
  processPane.id = "resource-processes";
  let processes, cards, mounts, samples, interval, clearSample, placeSample;
  const views = resourceElement("div", "resource-views");
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "Resource view");
  const choices = [overview, processPane].map((panel, i) => {
    const choice = resourceElement("button", "", i ? "Top processes" : "Overview");
    choice.type = "button";
    choice.setAttribute("aria-controls", panel.id);
    choice.onclick = () => selectView(i === 1);
    views.append(choice);
    return choice;
  });
  detail.append(views, overview, processPane);
  function selectView(open, notify = true) {
    if (notify && processPane.hidden === !open) return;
    if (open) {
      clearSample?.();
      processes ??= processTable(processPane, processDemandChanged);
    }
    overview.hidden = open;
    processPane.hidden = !open;
    choices[0].setAttribute("aria-pressed", String(!open));
    choices[1].setAttribute("aria-pressed", String(open));
    if (!open) {
      processes?.reset();
      if (notify && detail.closest("dialog[open]")) updateDetail();
    }
    if (detail.parentElement) detail.parentElement.scrollTop = 0;
    if (notify) processDemandChanged?.();
  }
  function processRequest() {
    return !processPane.hidden && detail.closest("dialog[open]") &&
      processPane.checkVisibility({ visibilityProperty: true }) ? processes.request() : null;
  }
  document.getElementById("dialog").addEventListener("close", () => {
    if (!processPane.hidden && !detail.closest("dialog[open]")) selectView(false);
  });
  selectView(false, false);
  function claimSample(clear, place) {
    if (clearSample !== clear) clearSample?.();
    clearSample = clear;
    placeSample = place;
  }
  document.getElementById("dialog-body").addEventListener("scroll", () => placeSample?.(), { passive: true });
  new ResizeObserver(() => placeSample?.()).observe(grid);
  function updateTime() {
    resourceText(
      note,
      samples.length
        ? "Past 3 minutes · Updated " +
            localTimeLabel(new Date(samples.at(-1).atMs), undefined, true)
        : "Resource readings unavailable.",
    );
  }
  function updateDetail(reset = false) {
    cards ??= buildResourceCards(grid, mounts, (...args) => resourceInspector(...args, claimSample));
    updateTime();
    for (const card of cards) card.update(samples, interval, reset);
  }
  return {
    open(show) {
      selectView(false, false);
      updateDetail(true);
      show(detail);
      if (detail.parentElement) detail.parentElement.scrollTop = 0;
      processDemandChanged?.();
    },
    update(points, cadence, volumes) {
      if (mounts !== volumes) {
        clearSample = placeSample = cards = undefined;
        mounts = volumes;
      }
      samples = points;
      interval = cadence;
      if (!overview.hidden && detail.closest("dialog[open]")) updateDetail();
    },
    updateTime, processRequest,
    updateProcesses: (snapshot, error) => processes?.render(snapshot, error),
  };
}

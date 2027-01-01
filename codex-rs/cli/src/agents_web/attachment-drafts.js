export const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i;

const prefix = "codex-attachments:";
const bodyPrefix = "codex-attachment-body:";
const bodyKey = (thread, id) => `${bodyPrefix}${thread}:${id}`;
const empty = [];

const waitingFileReads = [];
let activeFileReads = 0;
export async function readFilePart(read) {
  if (activeFileReads === 4) await new Promise(resolve => waitingFileReads.push(resolve));
  else activeFileReads++;
  try {
    return await read();
  } finally {
    const next = waitingFileReads.shift();
    if (next) next();
    else activeFileReads--;
  }
}

export function fileDataUrl(blob) {
  return readFilePart(() => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  }));
}

// Abandoned tabs cannot report a final removal.
const fileDatabase = "ccx-draft-files";
export const SMALL_DRAFT_FILE_BYTES = 256 * 1024;
const maxStoredFiles = 64;
const maxBatchBytes = 4 * 1024 * 1024;
const fileLifetime = 7 * 24 * 60 * 60 * 1000;
let database, tabOwner, storeBlobs = true;
function tabFiles() {
  return tabOwner ??= Promise.resolve().then(() => {
    const previous = sessionStorage.getItem("ccx-draft-tab");
    const tab = previous || crypto.randomUUID();
    if (!previous) sessionStorage.setItem("ccx-draft-tab", tab);
    const locks = navigator.locks;
    if (!locks) return { tab, shared: true };
    return new Promise((resolve, reject) => {
      const hold = (id, clone) => locks.request("ccx-draft-tab:" + id, { ifAvailable: true }, async lock => {
        if (!lock) return hold(crypto.randomUUID(), true);
        if (clone) {
          await draftFile([tab, id], "clone");
          sessionStorage.setItem("ccx-draft-tab", id);
        }
        resolve({ tab: id });
        await new Promise(done => {
          const leave = event => {
            if (event.persisted) return;
            window.removeEventListener("pagehide", leave);
            done();
          };
          window.addEventListener("pagehide", leave);
        });
      });
      hold(tab, false).catch(reject);
    });
  });
}
function openFileDatabase() {
  return database ??= new Promise((resolve, reject) => {
    const open = indexedDB.open(fileDatabase, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files").createIndex("expires", "expires");
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Draft file storage is busy."));
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) return db.close();
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
  }).catch(error => { database = undefined; throw error; });
}

async function draftFile(key, action, data, current) {
  const db = await openFileDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("files", "readwrite"), store = tx.objectStore("files");
    let value;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    if (action === "clone") {
      const [source, target] = key;
      const count = store.count();
      count.onsuccess = () => {
        let room = maxStoredFiles - count.result;
        if (!room) return;
        const read = store.openCursor(IDBKeyRange.bound([source], [source, []]));
        read.onsuccess = () => {
          const row = read.result;
          if (!row) return;
          if (row.value.expires > Date.now()) {
            store.put(row.value, [target, ...row.key.slice(1)]);
            --room;
          }
          if (room) row.continue();
        };
      };
    } else if (action === "remove") {
      store.delete(key);
    } else if (action === "read") {
      // A failed file can fall back while its siblings finish reading.
      tx.onerror = event => event.preventDefault();
      value = new Map();
      for (const { id } of data) {
        if (typeof id !== "string") continue;
        const fileKey = [...key, id], read = store.get(fileKey);
        read.onsuccess = () => {
          if (read.result?.expires > Date.now()) value.set(id, read.result.bytes);
          else if (read.result) store.delete(fileKey);
        };
      }
    } else {
      const rows = data.filter(([file]) => current(file));
      if (!rows.length) return;
      const now = Date.now(), expired = store.index("expires").openKeyCursor(IDBKeyRange.upperBound(now));
      expired.onsuccess = () => {
        const row = expired.result;
        if (row) {
          store.delete(row.primaryKey);
          row.continue();
          return;
        }
        const count = store.count();
        count.onsuccess = () => {
          const room = Math.max(0, maxStoredFiles - count.result);
          function put(existing) {
            value = new Set();
            let free = room;
            try {
              for (const [file, bytes] of rows) {
                if (existing && !existing.has(file.id)) {
                  if (!free) continue;
                  free--;
                }
                const request = store.put({ bytes, expires: now + fileLifetime }, [...key, file.id]);
                request.onsuccess = () => value.add(file);
                request.onerror = event => {
                  if (request.error?.name !== "UnknownError" && request.error?.name !== "DataCloneError")
                    event.preventDefault();
                };
              }
            } catch (error) {
              reject(error);
              tx.abort();
            }
          }
          if (rows.length <= room) return put();
          // Existing keys can be replaced even when other tabs fill the store.
          const keys = store.getAllKeys(IDBKeyRange.bound(key, [...key, []]));
          keys.onsuccess = () => put(new Set(keys.result.map(key => key.at(-1))));
        };
      };
    }
  });
}

function bodyOf(file) {
  const url = file.part?.url ?? file.url;
  return typeof url === "string" && url.startsWith("data:") ? url : null;
}

function restoredPart({ id, name }, part) {
  return {
    id, name, part,
    url: part.type === "image" && inlineImage.test(part.url) ? part.url : undefined,
    size: part.type === "file" ? 0 : part.url?.length ?? 0,
  };
}

function reference(file) {
  const part = file.part ?? file.missingInput ?? { type: "image" };
  if (file.storedPart) return { id: file.id, name: file.name, part: file.storedPart, body: file.body ?? "indexed" };
  if (file.part?.blob) {
    const { blob, ...metadata } = part;
    return { id: file.id, name: file.name, part: metadata, body: "indexed" };
  }
  if (!file.part || bodyOf(file)) {
    const { url, ...metadata } = part;
    return { id: file.id, name: file.name, part: metadata, body: true };
  }
  return { id: file.id, name: file.name, part };
}

function fits(key, value) {
  try {
    sessionStorage.setItem(key, value);
    return true;
  } catch (error) {
    if (error?.name === "QuotaExceededError") return false;
    throw error;
  }
}

// Snapshot reference strings in storage order. Decode each one when its thread needs it.
export class TabAttachmentDrafts {
  #threads = new Map();
  #saved = new Set();
  #evicted = new Map();
  #saving = new WeakMap();
  #writes = Promise.resolve();
  #restoring = new WeakMap();
  isSaving(file) {
    return this.#saving.has(file);
  }
  deliveryReference(file) {
    const { id, name, part, body } = reference(file);
    if (!body || (body === true && !file.storedPart && this.isVolatile(file))) return file;
    return { id, name, storedPart: part, body, size: 0 };
  }
  async #file(key, action, data, current) {
    const owner = await tabFiles();
    if (owner.shared && action !== "read") return;
    return draftFile([owner.tab, this.scope, ...key], action, data, current);
  }
  async #saveFiles(thread, batch) {
    const current = file => this.#saving.get(file) === batch &&
      (this.get(thread).includes(file) || this.retained(thread, file.id));
    const files = batch.filter(current);
    const save = rows => rows.length ? this.#file([thread], "write", rows, current) : undefined;
    let stored;
    try {
      if (storeBlobs) {
        try {
          stored = await save(files.map(file => [file, file.part.blob]));
        } catch (error) {
          if (error?.name !== "DataCloneError" && error?.name !== "UnknownError") throw error;
          storeBlobs = false;
        }
      }
      if (!storeBlobs && !stored) {
        const buffers = await Promise.all(files.map(async file => {
          try {
            return [file, await readFilePart(() => file.part.blob.arrayBuffer())];
          } catch {
            return null;
          }
        }));
        stored = await save(buffers.filter(row => row && current(row[0])));
      }
    } catch {
      // Files outside IndexedDB can still fit in tab storage.
    }
    await Promise.all(batch.map(async file => {
      try {
        if (!current(file)) return;
        if (!stored?.has(file)) {
          const url = await fileDataUrl(file.part.blob);
          if (!current(file)) return;
          sessionStorage.setItem(this.scope + bodyKey(thread, file.id), url);
        }
        this.#saved.add(file.id);
      } catch {
        // Keep the body sendable in this tab if both stores refuse it.
      } finally {
        if (this.#saving.get(file) === batch) {
          this.#saving.delete(file);
          this.onEvict(thread);
        }
      }
    }));
  }
  #saveBatches(thread, files) {
    for (let start = 0; start < files.length;) {
      let end = start + 1, bytes = files[start].part.blob.size;
      while (end < files.length && end - start < maxStoredFiles && bytes + files[end].part.blob.size <= maxBatchBytes) {
        bytes += files[end].part.blob.size;
        end++;
      }
      // Finish the current ArrayBuffer copies before reading the next batch.
      const batch = files.slice(start, end);
      for (const file of batch) this.#saving.set(file, batch);
      this.#writes = this.#writes.then(() => this.#saveFiles(thread, batch));
      start = end;
    }
  }
  constructor(onEvict, scope = "", retained = () => false) {
    this.onEvict = onEvict;
    this.scope = scope;
    this.retained = retained;
    try {
      if (sessionStorage.getItem("ccx-draft-tab")) void tabFiles().catch(() => {});
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(scope + prefix)) continue;
        try {
          const raw = sessionStorage.getItem(key);
          if (raw) this.#threads.set(key.slice(scope.length + prefix.length), raw);
        } catch {
          // One unavailable draft must not hide the others.
        }
      }
    } catch {
      // Some browsers disable storage but still allow composing in memory.
    }
  }
  async restoreFiles(thread, files) {
    const pending = files.filter(file => file.storedPart && !file.part);
    if (!pending.length) return;
    const fallbacks = pending.map(file => this.#evicted.get(bodyKey(thread, file.id))?.url);
    const indexed = pending.filter(file => file.body !== true);
    const read = indexed.length ? this.#file([thread], "read", indexed).catch(() => undefined) : Promise.resolve();
    for (const file of pending) this.#restoring.set(file, read);
    const bodies = await read;
    for (const [index, file] of pending.entries()) {
      this.#restoring.delete(file);
      if (file.part) continue;
      const part = file.storedPart, key = bodyKey(thread, file.id);
      let bytes = bodies?.get(file.id);
      if (bytes instanceof ArrayBuffer) bytes = new Blob([bytes], { type: "application/octet-stream" });
      if (bytes instanceof Blob) {
        file.part = { ...part, blob: bytes };
        this.#evicted.delete(key);
        this.#saved.add(file.id);
      } else {
        let stored;
        try { stored = sessionStorage.getItem(this.scope + key); } catch {}
        const url = stored ?? this.#evicted.get(key)?.url ?? fallbacks[index];
        if (url?.startsWith("data:application/octet-stream;base64,")) {
          file.part = { ...part, url };
          delete file.storedPart;
          if (stored) this.#saved.add(file.id);
        } else file.missingInput = part;
      }
    }
    this.onEvict(thread);
  }
  releaseFile(thread, file) {
    const draft = this.#draft(thread);
    if (this.retained(thread, file.id) || (draft?.refs ?? draft)?.some(entry => entry.id === file.id)) return;
    const read = this.#restoring.get(file);
    if (read) {
      void read.then(() => this.releaseFile(thread, file));
      return;
    }
    this.#saved.delete(file.id);
    this.#evicted.delete(bodyKey(thread, file.id));
    try { sessionStorage.removeItem(this.scope + bodyKey(thread, file.id)); } catch {}
    if (file.part?.blob || (file.storedPart && file.body !== true))
      void this.#file([thread, file.id], "remove").catch(() => {});
  }
  #draft(thread) {
    const draft = this.#threads.get(thread);
    if (typeof draft !== "string") return draft;
    try {
      const refs = JSON.parse(draft);
      if (
        Array.isArray(refs) && refs.length &&
        refs.every(ref =>
          typeof ref?.id === "string" && typeof ref.name === "string" &&
          typeof ref.part?.type === "string" && ref.part.type !== "text",
        )
      ) {
        const stored = { refs };
        this.#threads.set(thread, stored);
        return stored;
      }
    } catch {
      // A damaged draft must not hide the others.
    }
    this.#threads.delete(thread);
  }
  has(thread) {
    return Boolean(this.#draft(thread));
  }
  *keys() {
    for (const thread of this.#threads.keys())
      if (this.has(thread)) yield thread;
  }
  names(thread) {
    const draft = this.#draft(thread);
    return (draft?.refs ?? draft ?? empty).map((file) => file.name);
  }
  isVolatile(file) {
    return !this.#saved.has(file.id);
  }
  *volatileFiles() {
    for (const { thread, file } of this.#evicted.values()) yield { thread, file };
    for (const [thread, files] of this.#threads) {
      if (!Array.isArray(files)) continue;
      for (const file of files) {
        if (!file.missingInput && this.isVolatile(file) && !this.#evicted.has(bodyKey(thread, file.id)))
          yield { thread, file };
      }
    }
  }
  hasVolatileFiles() {
    return !this.volatileFiles().next().done;
  }
  get(thread) {
    const draft = this.#draft(thread);
    if (!draft?.refs) return draft ?? empty;
    const files = draft.refs.map(ref => {
      const { id, name, body } = ref;
      let part = ref.part;
      if (body === "indexed") return { id, name, size: 0, storedPart: part };
      if (body) {
        const key = bodyKey(thread, id);
        const evicted = this.#evicted.get(key);
        if (evicted) return evicted.file;
        let url;
        try {
          url = sessionStorage.getItem(this.scope + key);
        } catch {
          // The filename remains usable if storage access changes.
        }
        if (!url?.startsWith("data:"))
          return { id, name, missingInput: part, size: 0 };
        part = { ...part, url };
      }
      this.#saved.add(id);
      return restoredPart(ref, part);
    });
    this.#threads.set(thread, files);
    void this.restoreFiles(thread, files);
    return files;
  }
  // Text and attachment names take precedence over cached image bytes.
  saveValue(key, value, keepDeliveryFiles = false) {
    try {
      if (fits(key, value)) return true;
      if (!this.#threads.size) return false;
      const bodies = new Set(Object.keys(sessionStorage).filter(k => k.startsWith(this.scope + bodyPrefix)));
      if (!bodies.size) return false;
      for (const thread of this.#threads.keys()) {
        const draft = this.#draft(thread);
        for (let file of draft?.refs ?? draft ?? empty) {
          const body = bodyKey(thread, file.id);
          if (!bodies.has(this.scope + body) || (keepDeliveryFiles && this.retained(thread, file.id))) continue;
          let url;
          if (draft.refs) {
            if (!file.body) continue;
          } else {
            if (!this.#saved.has(file.id)) continue;
            url = bodyOf(file);
            if (!url && !file.part?.blob) continue;
          }
          try { url ||= sessionStorage.getItem(this.scope + body); } catch { continue; }
          if (!url?.startsWith(file.body === "indexed" ? "data:application/octet-stream;base64," : "data:")) continue;
          if (draft.refs) file = restoredPart(file, { ...file.part, url });
          sessionStorage.removeItem(this.scope + body);
          this.#saved.delete(file.id);
          this.#evicted.set(body, { thread, file, url });
          this.onEvict();
          if (fits(key, value)) return true;
        }
      }
    } catch {
      // Access can be revoked while the page is open.
    }
    return false;
  }
  // Retry displaced bodies when leaving the page, outside the typing path.
  flushEvicted() {
    for (const [key, { file, url }] of this.#evicted) {
      try {
        sessionStorage.setItem(this.scope + key, url);
        this.#saved.add(file.id);
        this.#evicted.delete(key);
        this.onEvict();
      } catch {
        // The saved name will let the user reattach the file.
      }
    }
  }
  set(thread, files) {
    const old = this.get(thread);
    if (files.length === old.length && files.every((f, i) => f === old[i]))
      return;
    if (files.length) this.#threads.set(thread, files);
    else this.#threads.delete(thread);
    const key = this.scope + prefix + thread;
    const keep = new Set(files.map((file) => file.id));
    try {
      for (const file of old) {
        if (keep.has(file.id)) continue;
        if (file.part?.type === "file" || file.storedPart) this.releaseFile(thread, file);
        else {
          this.#evicted.delete(bodyKey(thread, file.id));
          this.#saved.delete(file.id);
          sessionStorage.removeItem(this.scope + bodyKey(thread, file.id));
        }
      }
      if (!files.length) {
        sessionStorage.removeItem(key);
        return;
      }
      if (!this.saveValue(key, JSON.stringify(files.map(reference)))) {
        sessionStorage.removeItem(key);
        for (const file of files) {
          sessionStorage.removeItem(this.scope + bodyKey(thread, file.id));
          this.#saved.delete(file.id);
          this.#evicted.delete(bodyKey(thread, file.id));
        }
        return;
      }
      const previous = new Map(old.map((file) => [file.id, file]));
      const blobs = [];
      for (const file of files) {
        if (file.part?.blob) {
          if (previous.get(file.id) !== file) blobs.push(file);
          continue;
        }
        const body = bodyOf(file);
        if (!body) {
          if (file.part) this.#saved.add(file.id);
          continue;
        }
        if (previous.get(file.id) === file) continue;
        try {
          sessionStorage.setItem(this.scope + bodyKey(thread, file.id), body);
          this.#saved.add(file.id);
        } catch {
          this.#saved.delete(file.id);
          sessionStorage.removeItem(this.scope + bodyKey(thread, file.id));
        }
      }
      this.#saveBatches(thread, blobs);
    } catch {
      for (const file of files) this.#saved.delete(file.id);
    }
  }
}

// The original scope retains the legacy keys. Other owners use independent
// keys so switching accounts never needs to copy large image bodies.
export function installDraftScope(readOwner, saveOwner, reset, redraw) {
  const storageKey = "codex-draft-accounts";
  const valid = (id) =>
    id === "local" || /^(?:provider-)?[a-f0-9]{64}$/.test(id);
  let original, active, inUse = false, committed = false;
  let recovery = history.state?.draftAccounts;
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(storageKey));
    inUse = Object.keys(sessionStorage).some((key) =>
      /^(?:codex-owner:[^:]+:)?(?:codex-draft:|codex-attachments:|codex-pending-side-drafts$)/.test(key),
    );
  } catch {}
  committed = valid(saved?.original) && valid(saved?.active);
  const binding = committed ? saved : recovery;
  if (valid(binding?.original) && valid(binding?.active)) {
    original = binding.original;
    active = binding.active;
    inUse = true;
  }
  const prefix = active && active !== original ? `codex-owner:${active}:` : "";

  const editor = document.getElementById("message");
  const wait = document.getElementById("account-transition");
  const label = document.getElementById("account-transition-label");
  const retry = document.getElementById("account-transition-retry");
  let pending = false, generation = 0, boundary = false, reloading = false;
  let available = false, identifying = false, firstIdentity, verification, focus;
  const lockedFields = new Set();
  const inerted = new Set();
  function cover(covered) {
    if (covered && !pending) {
      focus = document.activeElement;
      // WebKit can still edit the previously focused field behind an inert ancestor.
      for (const field of [editor, focus]) {
        if (field?.matches("input,textarea") && !field.readOnly) {
          field.readOnly = true;
          lockedFields.add(field);
        }
      }
    } else if (!covered && pending) {
      for (const field of lockedFields) field.readOnly = false;
      lockedFields.clear();
    }
    const entering = covered && !pending;
    pending = covered;
    document.documentElement.toggleAttribute("data-checking-draft-owner", covered);
    wait.hidden = !covered;
    if (covered) {
      for (const node of document.querySelectorAll(
        "#workspace-bar, #workspace, dialog[open]",
      )) {
        if (!node.inert) {
          node.inert = true;
          inerted.add(node);
        }
      }
      if (entering) wait.focus({ preventScroll: true });
      document.title = "Agents";
    } else {
      for (const node of inerted) node.inert = false;
      inerted.clear();
      if (focus?.isConnected && (document.activeElement === document.body || wait.contains(document.activeElement)) &&
          focus !== document.body && focus.getClientRects().length)
        focus.focus({ preventScroll: true });
      focus = null;
    }
  }
  function failed(message) {
    label.textContent = message;
    retry.hidden = false;
    cover(true);
  }
  function store(owner) {
    const record = { original, active: owner };
    if (saveOwner(storageKey, JSON.stringify(record))) {
      if (recovery) {
        const { draftAccounts, ...rest } = history.state ?? {};
        history.replaceState(rest, "");
        recovery = null;
      }
      return true;
    }
    // The current history entry survives a reload even when session storage is full.
    recovery = record;
    history.replaceState({ ...history.state, draftAccounts: record }, "");
    return false;
  }
  function check(changed = false) {
    if (changed && inUse) boundary = true;
    if (reloading || !inUse || !available) return;
    identifying = true;
    if (boundary || active || pending) cover(true);
    const request = ++generation;
    retry.hidden = true;
    label.textContent = "Checking session access…";
    const identity = readOwner().then((reply) => {
      if (!/^[a-f0-9]{64}$/.test(reply?.owner)) return null;
      return (reply.accountPrincipal === true ? "" : "provider-") + reply.owner;
    }).catch(() => null);
    if (!original && !boundary) firstIdentity ??= identity;
    // Older daemons also announce same-owner routing readiness without a reason.
    const corroborate = !original && boundary && firstIdentity;
    verification = Promise.all([identity, corroborate || null]).then(([current, first]) => {
      if (request !== generation) return;
      identifying = false;
      if (!current && active && /^[a-f0-9]{64}$/.test(active)) {
        failed("The account for the saved drafts could not be verified.");
        return;
      }
      const owner = current ?? "local";
      if (!original) {
        const samePrincipal = current === first && /^[a-f0-9]{64}$/.test(first);
        original = !boundary || samePrincipal ? owner : "local";
        firstIdentity = null;
      }
      if (owner !== (active ?? original)) {
        // Keep the existing binding until a new one can be committed.
        if (!saveOwner(storageKey, JSON.stringify({ original, active: owner }))) {
          failed("The browser could not save the draft account change.");
          return;
        }
        reloading = true;
        cover(true);
        reset();
        return;
      }
      active = owner;
      // An unchanged, committed binding survives a reconnect even if storage is now unavailable.
      try {
        committed ||= store(owner);
        if (!committed) {
          failed("The browser could not save the draft account. Free space and retry.");
          return;
        }
      } catch {
        failed("The browser could not save the draft account.");
        return;
      }
      boundary = false;
      cover(false);
      redraw();
    });
  }
  retry.onclick = () => check();
  if (inUse) cover(true);
  return {
    prefix,
    get pending() {
      return pending;
    },
    check,
    connected() {
      available = true;
      check();
    },
    claim() {
      inUse = true;
      if (!active && !identifying) check();
    },
    async ready({ waitForCurrentCheck = false } = {}) {
      if (waitForCurrentCheck && pending && verification) await verification;
      if (pending || reloading || !available) return false;
      inUse = true;
      if (!active && !identifying) check();
      const request = generation;
      if (verification) await verification;
      return request === generation && !pending && !reloading && Boolean(active);
    },
    interrupted() {
      generation++;
      available = identifying = false;
    },
    suspend() {
      generation++;
      if (inUse) cover(true);
    },
  };
}

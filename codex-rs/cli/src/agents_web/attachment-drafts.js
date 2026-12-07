export const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i;

const prefix = "codex-attachments:";
const bodyKey = (thread, id) => `codex-attachment-body:${thread}:${id}`;
const empty = [];

function bodyOf(file) {
  const url = file.part?.url ?? file.url;
  return typeof url === "string" && url.startsWith("data:") ? url : null;
}

function reference(file) {
  const part = file.part ?? file.missingInput ?? { type: "image" };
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

// Only the small ordered references are read when the catalog opens.
export class TabAttachmentDrafts {
  #threads = new Map();
  #saved = new Set();
  #evicted = new Map();
  constructor(onEvict) {
    this.onEvict = onEvict;
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(prefix)) continue;
        try {
          const refs = JSON.parse(sessionStorage.getItem(key));
          if (
            Array.isArray(refs) &&
            refs.length &&
            refs.every(
              (ref) =>
                typeof ref?.id === "string" &&
                typeof ref.name === "string" &&
                typeof ref.part?.type === "string" &&
                ref.part.type !== "text",
            )
          )
            this.#threads.set(key.slice(prefix.length), { refs });
        } catch {
          // A damaged draft must not hide the others.
        }
      }
    } catch {
      // Some browsers disable storage but still allow composing in memory.
    }
  }
  has(thread) {
    return this.#threads.has(thread);
  }
  keys() {
    return this.#threads.keys();
  }
  names(thread) {
    const draft = this.#threads.get(thread);
    return (draft?.refs ?? draft ?? empty).map((file) => file.name);
  }
  isVolatile(file) {
    return !this.#saved.has(file.id);
  }
  *volatileFiles() {
    for (const [thread, files] of this.#threads) {
      if (!Array.isArray(files)) continue;
      for (const file of files) {
        if (!file.missingInput && this.isVolatile(file)) yield { thread, file };
      }
    }
  }
  hasVolatileFiles() {
    return !this.volatileFiles().next().done;
  }
  get(thread) {
    const draft = this.#threads.get(thread);
    if (!draft?.refs) return draft ?? empty;
    const files = draft.refs.map(({ id, name, part, body }) => {
      if (body) {
        let url;
        try {
          url = sessionStorage.getItem(bodyKey(thread, id));
        } catch {
          // The filename remains usable if storage access changes.
        }
        if (!url?.startsWith("data:"))
          return { id, name, missingInput: part, size: 0 };
        part = { ...part, url };
      }
      this.#saved.add(id);
      return {
        id,
        name,
        part,
        url:
          part.type === "image" && inlineImage.test(part.url)
            ? part.url
            : undefined,
        size: part.url?.length ?? 0,
      };
    });
    this.#threads.set(thread, files);
    return files;
  }
  // Text and attachment names take precedence over cached image bytes.
  saveValue(key, value) {
    try {
      if (fits(key, value)) return true;
      for (const thread of this.#threads.keys()) {
        for (const file of this.get(thread)) {
          if (!bodyOf(file) || !this.#saved.has(file.id)) continue;
          sessionStorage.removeItem(bodyKey(thread, file.id));
          this.#saved.delete(file.id);
          this.#evicted.set(file, thread);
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
    for (const [file, thread] of this.#evicted) {
      try {
        sessionStorage.setItem(bodyKey(thread, file.id), bodyOf(file));
        this.#saved.add(file.id);
        this.#evicted.delete(file);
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
    const key = prefix + thread;
    const keep = new Set(files.map((file) => file.id));
    try {
      for (const file of old) {
        if (keep.has(file.id)) continue;
        this.#evicted.delete(file);
        this.#saved.delete(file.id);
        sessionStorage.removeItem(bodyKey(thread, file.id));
      }
      if (!files.length) {
        sessionStorage.removeItem(key);
        return;
      }
      if (!this.saveValue(key, JSON.stringify(files.map(reference)))) {
        sessionStorage.removeItem(key);
        for (const file of files) {
          sessionStorage.removeItem(bodyKey(thread, file.id));
          this.#saved.delete(file.id);
          this.#evicted.delete(file);
        }
        return;
      }
      const previous = new Map(old.map((file) => [file.id, file]));
      for (const file of files) {
        const body = bodyOf(file);
        if (!body) {
          if (file.part) this.#saved.add(file.id);
          continue;
        }
        if (previous.get(file.id) === file) continue;
        try {
          sessionStorage.setItem(bodyKey(thread, file.id), body);
          this.#saved.add(file.id);
        } catch {
          this.#saved.delete(file.id);
          sessionStorage.removeItem(bodyKey(thread, file.id));
        }
      }
    } catch {
      for (const file of files) this.#saved.delete(file.id);
    }
  }
}

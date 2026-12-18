const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function orderedPins(ids) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length)
    throw new Error("The device pin list is invalid.");
  for (const id of ids)
    if (typeof id !== "string" || id.length !== 36 || !sessionId.test(id))
      throw new Error("The device pin list is invalid.");
  return ids;
}

const databaseName = "codex-device-pins";

export async function mayHaveDevicePins() {
  if (!indexedDB.databases) return true;
  return (await indexedDB.databases()).some(database => database.name === databaseName);
}

function accessDevicePins(scope, update = null) {
  return new Promise((resolve, reject) => {
    if (typeof scope !== "string" || scope.length !== 64 || !/^[0-9a-f]+$/.test(scope))
      throw new Error("The device pin owner is unavailable.");
    const opening = indexedDB.open(databaseName, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("pins");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const tx = db.transaction("pins", update === null ? "readonly" : "readwrite");
        db.close();
        const store = tx.objectStore("pins");
        const read = store.get(scope);
        let pins, failure;
        tx.oncomplete = () => resolve(pins);
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("Could not access device pins."));
        read.onsuccess = () => {
          try {
            pins = orderedPins(read.result === undefined ? [] : read.result);
            if (update !== null) {
              pins = orderedPins(update(pins)).slice();
              if (pins.length) store.put(pins, scope);
              else store.delete(scope);
            }
          } catch (error) {
            failure = error;
            tx.abort();
          }
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

export function readDevicePins(scope) {
  return accessDevicePins(scope);
}

export function editDevicePins(scope, update) {
  if (typeof update !== "function")
    return Promise.reject(new TypeError("A device pin update is required."));
  return accessDevicePins(scope, update);
}

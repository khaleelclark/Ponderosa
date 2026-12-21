export interface ChatCreationTextCapture {
  text?: string;
  openingText?: string;
  rawText?: string;
  pastedText?: string;
}

/** Browser-owned bytes until a draft or opening message takes ownership. */
async function creationCapture<T>(mode: "read" | "write" | "remove", key: string, value?: T): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("ponderosa-chat-creation-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(new Error("Chat recovery storage is unavailable."));
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("files", mode === "read" ? "readonly" : "readwrite");
      const store = tx.objectStore("files");
      const request = mode === "read" ? store.get(key) :
        mode === "write" ? store.add(value, key) : store.delete(key);
      tx.oncomplete = () => resolve(mode === "read" ? request.result : undefined);
      tx.onabort = tx.onerror = () => reject(new Error("New Chat contents could not be saved or recovered."));
    });
  } finally {
    db.close();
  }
}

export const chatCreationFiles = (mode: "read" | "write" | "remove", key: string, files?: File[]) =>
  creationCapture(mode, key, files);

export const chatCreationText = (mode: "read" | "write" | "remove", key: string, capture?: ChatCreationTextCapture) =>
  creationCapture(mode, `text:${key}`, capture);

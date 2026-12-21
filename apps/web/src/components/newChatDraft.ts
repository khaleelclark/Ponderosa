import { readChatState, writeChatState } from "../chatState";
import { createClientId } from "../clientId";

export interface NewChatDraft {
  text: string;
  files: File[];
  pastedText?: string;
  revision?: string;
}

export const emptyNewChatDraft: NewChatDraft = { text: "", files: [] };

// Keep unsent editable drafts separate from the immutable creation journal.
// Queue each key across unmount/remount so recovery sees any outstanding edit.
const operations = new Map<string, Promise<unknown>>();

async function transact<T>(
  mode: IDBTransactionMode,
  request: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("ponderosa-new-chat-drafts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("attachments");
    open.onsuccess = () => resolve(open.result);
    open.onerror = open.onblocked = () => reject(new Error("Browser draft storage is unavailable."));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("attachments", mode);
      const result = request(tx.objectStore("attachments"));
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = tx.onerror = () => reject(new Error("New Chat attachments could not be saved or recovered."));
    });
  } finally {
    db.close();
  }
}

function inOrder<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = operations.get(key);
  const next = (previous ?? Promise.resolve()).catch(() => undefined).then(operation);
  operations.set(key, next);
  const release = () => {
    if (operations.get(key) === next) operations.delete(key);
  };
  void next.then(release, release);
  return next;
}

export function readNewChatDraft(key: string): Promise<NewChatDraft> {
  return inOrder(key, async () => {
    const legacyText = readChatState(key);
    let promoted: NewChatDraft | undefined;
    const stored = await transact("readwrite", store => {
      const read = store.get(key);
      read.onsuccess = () => {
        const value = read.result;
        if ((value === undefined && legacyText) || (Array.isArray(value?.files) && value.revision === undefined)) {
          promoted = {
            text: legacyText ?? "",
            files: value?.files ?? [],
            pastedText: value?.pastedText,
            revision: createClientId(),
          };
          store.put(promoted, key);
        }
      };
      return read;
    });
    const value = promoted ?? stored;
    if (value === undefined) return emptyNewChatDraft;
    if (typeof value.text !== "string" || typeof value.revision !== "string" ||
        !Array.isArray(value.files) || value.files.some((file: unknown) => !(file instanceof File)) ||
        (value.pastedText !== undefined && typeof value.pastedText !== "string")) {
      throw new Error("The saved New Chat draft could not be read.");
    }
    if (legacyText && readChatState(key) === legacyText && !writeChatState(key, "")) {
      throw new Error("The previous New Chat draft could not be moved. Keep this page open and retry.");
    }
    return value;
  });
}

export type NewChatDraftChanges = Partial<Omit<NewChatDraft, "revision">>;

export function writeNewChatDraft(key: string, changes: NewChatDraftChanges, revision: string): Promise<string | undefined> {
  return inOrder(key, async () => {
    const previous = await transact("readwrite", store => {
      const read = store.get(key);
      read.onsuccess = () => store.put({ ...(read.result ?? emptyNewChatDraft), ...changes, revision }, key);
      return read;
    });
    return previous?.revision;
  });
}

export function readNewChatDraftRevision(key: string): Promise<string | undefined> {
  return inOrder(key, async () => (await transact("readonly", store => store.get(key)))?.revision);
}

// A settlement must preserve the entire revision, including unchanged fields.
export function clearNewChatDraft(key: string, revision?: string): Promise<boolean> {
  return inOrder(key, async () => {
    let matched = false;
    await transact("readwrite", store => {
      const read = store.get(key);
      read.onsuccess = () => {
        matched = revision === undefined ? read.result === undefined : read.result?.revision === revision;
        if (matched && read.result !== undefined) store.delete(key);
      };
      return read;
    });
    return matched;
  });
}

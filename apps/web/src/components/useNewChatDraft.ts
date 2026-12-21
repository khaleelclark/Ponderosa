import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createClientId } from "../clientId";
import { clearNewChatDraft, emptyNewChatDraft, readNewChatDraft, readNewChatDraftRevision, writeNewChatDraft, type NewChatDraft, type NewChatDraftChanges } from "./newChatDraft";

const newerDraftMessage = "This New Chat draft changed in another tab. Reload it to review the saved draft before sending.";

export function useNewChatDraft(key: string | undefined) {
  const [initial, setInitial] = useState<NewChatDraft>();
  const [hydration, retryHydration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [hasContent, setHasContent] = useState(false);
  const draft = useRef(emptyNewChatDraft);
  const pendingWrite = useRef<Promise<void>>();
  const savedRevision = useRef<string>();
  const changedElsewhere = useRef(false);
  const unsaved = useRef<NewChatDraftChanges>({});
  const transferred = useRef(false);

  useLayoutEffect(() => {
    if (!saving && !(initial && error)) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [saving, initial, error]);

  useEffect(() => {
    if (!key) return;
    let current = true;
    setError(undefined);
    void readNewChatDraft(key).then(saved => {
      if (!current || transferred.current) return;
      draft.current = saved;
      savedRevision.current = saved.revision;
      setHasContent(Boolean(saved.text || saved.files.length || saved.pastedText));
      setInitial(saved);
    }, failure => {
      if (current) setError(failure instanceof Error ? failure.message : "The New Chat draft could not be recovered.");
    });
    return () => { current = false; };
  }, [key, hydration]);

  const save = useCallback((changes: NewChatDraftChanges) => {
    if (!key || transferred.current) return;
    const next = { ...draft.current, ...changes };
    draft.current = next;
    unsaved.current = { ...unsaved.current, ...changes };
    setHasContent(Boolean(next.text || next.files.length || next.pastedText));
    setSaving(true);
    setError(undefined);
    const write = (pendingWrite.current ?? Promise.resolve()).catch(() => {}).then(async () => {
      const pending = unsaved.current;
      if (Object.keys(pending).length === 0) return;
      unsaved.current = {};
      const revision = createClientId();
      try {
        const previous = await writeNewChatDraft(key, pending, revision);
        if (previous !== savedRevision.current) {
          changedElsewhere.current = true;
          setConflict(true);
        }
        savedRevision.current = revision;
      } catch (failure) {
        unsaved.current = { ...pending, ...unsaved.current };
        throw failure;
      }
    });
    pendingWrite.current = write;
    void write.catch(() => {
      if (pendingWrite.current === write) setError("The New Chat draft could not be saved. Keep this page open and retry.");
    }).finally(() => {
      if (pendingWrite.current === write) setSaving(false);
    });
  }, [key]);

  const updateAttachments = useCallback((files: File[], pastedText: string | undefined) => {
    const changes: NewChatDraftChanges = {};
    if (draft.current.files !== files) changes.files = files;
    if (draft.current.pastedText !== pastedText) changes.pastedText = pastedText;
    if (Object.keys(changes).length) save(changes);
  }, [save]);

  const updateText = useCallback((text: string) => {
    if (draft.current.text !== text) save({ text });
  }, [save]);

  const captureRevision = async () => {
    if (!key) return undefined;
    await pendingWrite.current;
    const revision = savedRevision.current;
    if (changedElsewhere.current || await readNewChatDraftRevision(key) !== revision) {
      changedElsewhere.current = true;
      setConflict(true);
      throw new Error(newerDraftMessage);
    }
    return revision;
  };

  const clear = async () => {
    if (!key) return false;
    // Discard may drop failed local writes, but cannot clear a newer saved
    // revision from a different tab.
    await pendingWrite.current?.catch(() => {});
    if (changedElsewhere.current || !await clearNewChatDraft(key, savedRevision.current)) {
      changedElsewhere.current = true;
      setConflict(true);
      return false;
    }
    pendingWrite.current = undefined;
    savedRevision.current = undefined;
    unsaved.current = {};
    draft.current = emptyNewChatDraft;
    setInitial(emptyNewChatDraft);
    setHasContent(false);
    setError(undefined);
    setSaving(false);
    return true;
  };

  return {
    initial,
    saving,
    hasContent,
    error,
    conflict: conflict ? newerDraftMessage : undefined,
    updateText,
    updateAttachments,
    clear,
    markTransferred: () => { transferred.current = true; },
    captureRevision,
    retry() {
      if (!error) return;
      if (initial) save({});
      else retryHydration(value => value + 1);
    },
  };
}

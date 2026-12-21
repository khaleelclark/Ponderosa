const eventName = "ponderosa:chat-removed";

/** Both the workspace stream and exact receipt readback can confirm removal. */
export function publishChatRemoval(id: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(eventName, { detail: id }));
  }
}

export function subscribeToChatRemoval(onRemove: (id: string) => void): () => void {
  const listener = (event: Event) => onRemove((event as CustomEvent<string>).detail);
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}

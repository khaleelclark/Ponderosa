import { voiceSentenceBoundary } from "./voice-reply.js";

/** Make common Markdown read naturally without changing the durable message. */
export function speakableMessageText(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gmu, "")
    .replace(/```(?:[^\n]*)\n?([\s\S]*?)```/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/[*_~]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Split only normalized speech. The first phrase is intentionally short. */
export function* speechPhrases(text: string): Generator<string> {
  let tail = text.trim();
  while (tail) {
    const limit = 150;
    const window = tail.slice(0, limit);
    const sentence = voiceSentenceBoundary(window, window.length === tail.length);
    let cut = sentence || Math.min(tail.length, limit);
    if (!sentence && cut < tail.length) {
      const boundary = tail.lastIndexOf(" ", cut);
      if (boundary > 30) cut = boundary;
      if (/^[\uDC00-\uDFFF]$/u.test(tail[cut] ?? "")) cut--;
    }
    yield tail.slice(0, cut).trim();
    tail = tail.slice(cut).trimStart();
  }
}

export function speakableCallText(text: string): string {
  return speakableMessageText(text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, " ").replace(/`[^`]*`/gu, " "))
    .replace(/https?:\/\/\S+/gu, "").replace(/\s+/gu, " ").trim();
}

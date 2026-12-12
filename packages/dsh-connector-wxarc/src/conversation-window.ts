export const CHAT_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const CHAT_CONTINUOUS_GAP_MS = 60 * 60 * 1000;

export function sliceRecentConversation<T extends { ts: number; isBot: boolean }>(
  items: readonly T[],
  referenceMs: number,
): T[] {
  const recent = items.filter(({ ts }) => ts >= referenceMs - CHAT_HISTORY_WINDOW_MS && ts <= referenceMs);
  let cursor = referenceMs;
  let start = recent.length;
  while (start > 0) {
    const previous = recent[start - 1]!;
    if (cursor - previous.ts > CHAT_CONTINUOUS_GAP_MS) break;
    cursor = previous.ts;
    start--;
  }
  if (start === recent.length && recent.at(-1)?.isBot) return recent.slice(-1);
  return recent.slice(start);
}

import type { StickerLease, StickerReleaseScope, Stickers } from '../src/stickers.js';

export function hasLiveStickerTicket(
  stickers: Stickers,
  scope: StickerReleaseScope,
  now = Date.now(),
): boolean {
  const { ticket, runId, jobId } = scope;
  if (!ticket && !runId && jobId === undefined) return false;
  const tickets: ReadonlyMap<string, StickerLease> = stickers['tickets'];
  const pool: readonly (StickerLease | null | undefined)[] = ticket !== undefined
    ? [tickets.get(ticket), stickers.lease]
    : [...tickets.values(), stickers.lease];
  return pool.some((entry) =>
    entry != null && typeof entry.ticket === 'string' && entry.ticket.length > 0 &&
    now <= entry.expires && (ticket === undefined || entry.ticket === ticket) &&
    (runId === undefined || entry.runId === runId) && (jobId === undefined || entry.jobId === jobId),
  );
}

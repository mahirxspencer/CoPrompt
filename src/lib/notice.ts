/** A server refusal shown above the conversation until it is dismissed or times out. */
export interface Notice {
  seq: number;
  text: string;
}

export const NOTICE_DURATION_MS = 6000;

/**
 * A new refusal always gets a new sequence, even when the text is identical, so an
 * identical refusal restarts the banner's lifetime instead of keeping the old timer.
 * This also covers the race where the old timer's callback is already queued when a
 * new refusal arrives: clearTimeout cannot remove queued work, but the sequence check
 * stops that callback from clearing the newer notice.
 */
export function pushNotice(previous: Notice | null, text: string): Notice {
  return { seq: (previous?.seq ?? 0) + 1, text };
}

/** A dismiss timer may only clear the notice it was scheduled for. */
export function isNoticeCurrent(current: Notice | null, seq: number): boolean {
  return current?.seq === seq;
}

/** Starts the notice lifetime and returns the cleanup that cancels it. */
export function scheduleNoticeDismiss(
  onDismiss: () => void,
  delayMs: number = NOTICE_DURATION_MS
): () => void {
  const timer = setTimeout(onDismiss, delayMs);
  return () => clearTimeout(timer);
}

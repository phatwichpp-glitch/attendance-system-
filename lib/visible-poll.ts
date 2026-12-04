// Poll loop for pages that read Google Sheets on a timer (the teacher's session page
// and the projector). Every read there spends the teacher's per-user Sheets quota
// (60 reads/min) — the same quota the students' check-ins draw on, because the public
// check-in route reads with the teacher's token. On 2026-12-04 a session page polling
// 3 reads every 5 s ran the quota out and one student's check-in failed. So:
//   • the next poll is scheduled only after the previous one finished (no pile-up on
//     a slow response),
//   • nothing is polled while the tab is hidden; coming back refreshes at once (but
//     never sooner than one interval after the last poll — fast tab switching can't
//     turn into a burst of reads),
//   • when the server answers "busy" (Google quota hit — HTTP 429), back off to
//     `busyMs` so the students' check-ins get the quota first.

import { useEffect } from "react";

export const POLL_MS = 5_000;
export const BUSY_POLL_MS = 20_000;

/** What one poll reports back: "busy" = the server hit Google's quota, wait longer. */
export type PollOutcome = "ok" | "busy" | void;

/** The slice of `document` the loop needs (injectable for scripts/session-poll). */
export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", fn: () => void): void;
  removeEventListener(type: "visibilitychange", fn: () => void): void;
}

export function startVisiblePoll(
  fn: () => Promise<PollOutcome>,
  opts: { intervalMs?: number; busyMs?: number; doc?: VisibilitySource } = {}
): () => void {
  const intervalMs = opts.intervalMs ?? POLL_MS;
  const busyMs = opts.busyMs ?? BUSY_POLL_MS;
  const doc = opts.doc ?? document;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = false;
  let lastStart = 0;
  let nextGap = intervalMs;

  const hidden = () => doc.visibilityState === "hidden";
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const schedule = (ms: number) => {
    clear();
    if (!stopped && !hidden()) timer = setTimeout(run, Math.max(0, ms));
  };

  async function run() {
    timer = null;
    if (stopped || running || hidden()) return;
    running = true;
    lastStart = Date.now();
    let outcome: PollOutcome = "ok";
    try {
      outcome = await fn();
    } catch {
      // the page's own fetch handler deals with errors; keep polling
    } finally {
      running = false;
    }
    nextGap = outcome === "busy" ? busyMs : intervalMs;
    schedule(nextGap);
  }

  const onVisibility = () => {
    if (hidden()) { clear(); return; }
    if (running) return; // the poll in flight reschedules itself
    schedule(lastStart + nextGap - Date.now());
  };

  doc.addEventListener("visibilitychange", onVisibility);
  run();
  return () => {
    stopped = true;
    clear();
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}

/** React wrapper: polls `fn` (keep it stable with useCallback) while mounted. */
export function useVisiblePoll(fn: () => Promise<PollOutcome>, intervalMs = POLL_MS): void {
  useEffect(() => startVisiblePoll(fn, { intervalMs }), [fn, intervalMs]);
}

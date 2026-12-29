import { useSyncExternalStore } from "react";

/**
 * The last edit that can be undone. Every edit route returns a `batch_id`;
 * the toast in the shell offers to reverse it until the next edit replaces it
 * or it times out. Edits that failed say so in the same place.
 */
export interface UndoOffer {
  id: number;
  message: string;
  /** Null when there's nothing to undo: the message only says what didn't happen. */
  batchId: string | null;
  failed?: boolean;
}

let current: UndoOffer | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function offerUndo(message: string, batchId: string | null | undefined): void {
  if (!batchId) {
    clearFailed();
    return;
  }
  current = { id: ++seq, message, batchId };
  clearTimeout(timer);
  timer = setTimeout(dismissUndo, 15_000);
  emit();
}

/** Say that something didn't happen. It stays until it's closed, a later edit replaces it, or the page changes. */
export function sayFailed(message: string, batchId: string | null = null): void {
  current = { id: ++seq, message, batchId, failed: true };
  clearTimeout(timer);
  emit();
}

/** An edit went through: a message that an earlier one didn't is out of date. */
export function clearFailed(): void {
  if (current?.failed) dismissUndo();
}

export function dismissUndo(): void {
  clearTimeout(timer);
  if (current === null) return;
  current = null;
  emit();
}

/** Keep the toast up while the pointer or focus is on it. */
export function holdUndo(hold: boolean): void {
  clearTimeout(timer);
  if (!hold && current && !current.failed) timer = setTimeout(dismissUndo, 6_000);
}

export function useUndoOffer(): UndoOffer | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

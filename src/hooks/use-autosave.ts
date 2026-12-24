import { useCallback, useEffect, useRef, useState } from "react";
import { userErrorMessage } from "@/lib/user-error";

/** What a failed save reads as when the caller has no better words (WP 4.0: never the raw error text). */
export const AUTOSAVE_ERROR_FALLBACK = "Couldn't save your changes. Please try again.";

export type AutosaveStatus = "idle" | "dirty" | "saving" | "saved" | "invalid" | "error";

export type AutosaveState = {
  status: AutosaveStatus;
  /** Reason the value can't be saved (when status === "invalid"). */
  reason: string | null;
  /** A sentence for the last failed save (when status === "error"); never the raw error text. */
  error: string | null;
  /** Timestamp (ms) of the last successful save, or null. */
  savedAt: number | null;
  /**
   * Force a save now (bypasses the debounce). Safe to call repeatedly.
   * Resolves true when nothing is left unsaved, false when the latest value was
   * refused (invalid) or failed to save.
   */
  flush: () => Promise<boolean>;
  /** Retry after an error. */
  retry: () => Promise<void>;
};

type Options<T> = {
  /** The value to persist. Compared by JSON fingerprint. */
  value: T;
  /** Persists the value. Throwing marks the save as failed. */
  save: (value: T) => Promise<void> | void;
  /** Return a human-readable reason to block saving, or null when valid. */
  validate?: (value: T) => string | null;
  /** Debounce in ms (default 800). */
  delay?: number;
  /** When false, nothing is tracked or saved (e.g. still loading). */
  enabled?: boolean;
  /**
   * Words for a failed save. Defaults to userErrorMessage with AUTOSAVE_ERROR_FALLBACK; pass one when `save` throws
   * sentences of its own that should be shown as they are.
   */
  errorMessage?: (error: unknown) => string;
};

/** The baseline after a failed save. No fingerprint equals it: JSON never contains a bare word like this. */
const NOTHING_KNOWN_SAVED = "nothing known saved";

function fingerprint(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(Date.now());
  }
}

/** Stops a timer that has not run out, and forgets it. */
function stopTimer(timer: { current: ReturnType<typeof setTimeout> | null }) {
  if (timer.current) clearTimeout(timer.current);
  timer.current = null;
}

/**
 * Debounced auto-save with fingerprint de-duplication, single-flight writes,
 * and stale-response protection.
 *
 * The first fingerprint seen while `enabled` becomes the baseline, so hydrating
 * a form from the server never triggers a write.
 */
export function useAutosave<T>({
  value,
  save,
  validate,
  delay = 800,
  enabled = true,
  errorMessage,
}: Options<T>): AutosaveState {
  const [status, setStatus] = useState<AutosaveStatus>("idle");
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const saveRef = useRef(save);
  saveRef.current = save;
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const errorMessageRef = useRef(errorMessage);
  errorMessageRef.current = errorMessage;
  const valueRef = useRef(value);
  valueRef.current = value;

  const baselineRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The save under way: the fingerprint of the value it sent, and its end. */
  const inFlightRef = useRef<{ fp: string; done: Promise<void> } | null>(null);
  const seqRef = useRef(0);
  // Whether the most recent attempt left the latest value saved.
  const okRef = useRef(true);
  // The debounce. A ref like the callbacks above, so runSave can start it too.
  const startTimerRef = useRef(() => {});
  startTimerRef.current = () => {
    stopTimer(timerRef);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      // Starts nothing during a save: runSave starts the timer again once that save is done.
      if (!inFlightRef.current) void runSave();
    }, delay);
  };

  const runSave = useCallback(async (): Promise<void> => {
    const running = inFlightRef.current;
    if (running) {
      await running.done;
      // Changed since that save was sent? Then the latest value still has to go, unless another caller that was
      // waiting here too has just sent it.
      if (fingerprint(valueRef.current) === running.fp) return;
      if (inFlightRef.current) return inFlightRef.current.done;
      stopTimer(timerRef);
    }

    const snapshot = valueRef.current;
    const fp = fingerprint(snapshot);
    if (fp === baselineRef.current) {
      okRef.current = true;
      return;
    }

    const invalid = validateRef.current?.(snapshot) ?? null;
    if (invalid) {
      okRef.current = false;
      setReason(invalid);
      setStatus("invalid");
      return;
    }
    setReason(null);

    const seq = ++seqRef.current;
    setStatus("saving");

    const done = (async () => {
      try {
        await saveRef.current(snapshot);
        if (seq !== seqRef.current) return; // a newer save superseded this one
        baselineRef.current = fp;
        okRef.current = true;
        setError(null);
        setSavedAt(Date.now());
        if (fingerprint(valueRef.current) === fp) {
          setStatus("saved");
          return;
        }
        // Changed while saving, so not saved yet (or refused, as the effect below has said). The debounce picks it up;
        // it starts over here if it ran out during the save.
        setStatus((s) => (s === "invalid" ? s : "dirty"));
        if (!timerRef.current) startTimerRef.current();
      } catch (e) {
        if (seq !== seqRef.current) return;
        okRef.current = false;
        // The save may have been stored all the same (a lost answer), so no value counts as saved until the next save
        // succeeds: going back to the earlier value sends it again.
        baselineRef.current = NOTHING_KNOWN_SAVED;
        setError(errorMessageRef.current?.(e) ?? userErrorMessage(e, AUTOSAVE_ERROR_FALLBACK));
        setStatus("error");
      } finally {
        inFlightRef.current = null;
      }
    })();

    inFlightRef.current = { fp, done };
    return done;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const fp = fingerprint(value);
    if (baselineRef.current === null) {
      baselineRef.current = fp;
      return;
    }
    if (fp === baselineRef.current) {
      // Back to what is saved: nothing is unsaved, so a refusal of the value in between no longer applies.
      setReason(null);
      setStatus((s) => (s === "saving" || s === "saved" ? s : "idle"));
      return;
    }

    const invalid = validateRef.current?.(value) ?? null;
    if (invalid) {
      setReason(invalid);
      setStatus("invalid");
    } else {
      setReason(null);
      setStatus((s) => (s === "saving" ? s : "dirty"));
    }

    startTimerRef.current();
    return () => stopTimer(timerRef);
  }, [fingerprint(value), enabled, delay, runSave]);

  // Flush pending work when the component unmounts or the tab is hidden.
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => {
      if (document.visibilityState === "hidden") void runSave();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      stopTimer(timerRef);
      void runSave();
    };
  }, [enabled, runSave]);

  const flush = useCallback(async () => {
    stopTimer(timerRef);
    await runSave();
    return okRef.current;
  }, [runSave]);

  const retry = useCallback(async () => {
    await flush();
  }, [flush]);

  return { status, reason, error, savedAt, flush, retry };
}

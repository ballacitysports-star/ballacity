import { useEffect, useRef, useState } from "react";
import type { Game } from "@/lib/sample-data";
import { gameEndsAt, storedEndsAt } from "@/lib/game-time";

/** Parse "90 min" / "2 h" / "1.5 hr" into minutes. Defaults to 90. */
function parseDurationMin(duration: string | undefined): number {
  if (!duration) return 90;
  const m = duration.match(/([\d.]+)\s*(h|hr|hour|min|m)?/i);
  if (!m) return 90;
  const n = parseFloat(m[1]);
  const unit = (m[2] || "min").toLowerCase();
  if (unit.startsWith("h")) return Math.round(n * 60);
  return Math.round(n);
}

export type LiveStatus = "scheduled" | "in_progress" | "completed";

export function computeLiveStatus(game: Game, now: number = Date.now()): LiveStatus {
  // Respect an explicit host-set status when present.
  if (game.status === "in_progress" || game.status === "completed") return game.status;
  const start = new Date(game.date).getTime();
  if (Number.isNaN(start)) return "scheduled";
  const end = game.allDay ? gameEndsAt(game) : start + parseDurationMin(game.duration) * 60_000;
  if (now < start) return "scheduled";
  if (now < end) return "in_progress";
  return "completed";
}

/** The times that decide when a game is over, as one string for the hooks' keys. */
const timesKey = (g: Game) =>
  [g.date, g.duration, g.allDay ? `${g.endsAt}|${g.timezone}` : ""].join("|");

/**
 * True for an all-day game whose stored times are over before its last day is: a timed game made all-day that still has
 * its old times. The database takes nobody after them (enforce_game_join_gate), until the host saves the game again.
 */
export function oldEndPassed(
  game: Parameters<typeof storedEndsAt>[0],
  now: number = Date.now(),
): boolean {
  return !!game.allDay && now >= storedEndsAt(game);
}

/** Global 30s ticker so every subscriber re-renders together. */
const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;

function ensureTicker() {
  if (tickTimer || typeof window === "undefined") return;
  tickTimer = setInterval(() => {
    tickListeners.forEach((cb) => cb());
  }, 30_000);
}

export function useLiveStatus(game: Game): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>(() => computeLiveStatus(game));
  // Callers usually rebuild the `game` object every render, so the effect
  // must key off stable primitives — never the object identity — otherwise
  // setState → re-render → new object → effect re-run loops forever.
  const gameRef = useRef(game);
  gameRef.current = game;
  const key = `${game.id}|${timesKey(game)}|${game.status ?? ""}`;
  useEffect(() => {
    ensureTicker();
    const cb = () => {
      const next = computeLiveStatus(gameRef.current);
      setStatus((prev) => (prev === next ? prev : next));
    };
    cb();
    tickListeners.add(cb);
    return () => {
      tickListeners.delete(cb);
    };
  }, [key]);
  return status;
}

// ---------- Signup gate (blackout window + in-progress lockout) ----------

export const SIGNUP_CUTOFF_PRESETS: { value: number; label: string }[] = [
  { value: 0, label: "Off" },
  { value: 15, label: "15 min before" },
  { value: 30, label: "30 min before" },
  { value: 60, label: "1 hour before" },
  { value: 120, label: "2 hours before" },
  { value: 1440, label: "24 hours before" },
];

export function cutoffLabel(min: number | undefined): string {
  const m = Number(min ?? 0);
  return SIGNUP_CUTOFF_PRESETS.find((p) => p.value === m)?.label ?? `${m} min before`;
}

/** Human phrase for the cutoff amount, e.g. "30 min", "1 hour". */
export function cutoffAmountLabel(min: number | undefined): string {
  const m = Number(min ?? 0);
  if (m <= 0) return "";
  if (m % 1440 === 0) return `${m / 1440} day${m / 1440 > 1 ? "s" : ""}`;
  if (m % 60 === 0) return `${m / 60} hour${m / 60 > 1 ? "s" : ""}`;
  return `${m} min`;
}

export type JoinState =
  | "cancelled"
  | "open"
  | "roster_full"
  | "closed_cutoff"
  | "closed_by_host"
  | "old_end"
  | "in_progress"
  | "completed";

export type JoinGateOptions = {
  /** Remaining spots on the roster. Omit when unknown. */
  spotsLeft?: number;
};

export type JoinGate = {
  liveStatus: LiveStatus;
  joinState: JoinState;
  /** Short badge / CTA label. */
  label: string;
  /** Longer explanation for helper text and toasts. */
  reason: string;
  /** True when new joins, position picks and waitlist sign-ups are blocked. */
  locked: boolean;
  /**
   * True when joining is blocked but a waitlist sign-up still makes sense
   * (roster full, host-closed joins, or inside the signup blackout window).
   * False once the game is in progress or over.
   */
  waitlistOpen: boolean;
};

export function resolveJoinGate(
  game: Game,
  now: number = Date.now(),
  opts: JoinGateOptions = {},
): JoinGate {
  const liveStatus = computeLiveStatus(game, now);
  const cancelled =
    !!(game as { cancelledAt?: string | null }).cancelledAt || game.status === "cancelled";
  if (cancelled) {
    return {
      liveStatus,
      joinState: "cancelled",
      label: "Cancelled",
      reason: "The host cancelled this game.",
      locked: true,
      waitlistOpen: false,
    };
  }
  const cutoffMin = Number((game as { signupCutoffMin?: number }).signupCutoffMin ?? 0);

  if (liveStatus === "completed") {
    return {
      liveStatus,
      joinState: "completed",
      label: "Ended",
      reason: "This game has ended.",
      locked: true,
      waitlistOpen: false,
    };
  }
  // An all-day game takes players while its days last, unless the host started it.
  if (liveStatus === "in_progress" && !(game.allDay && game.status !== "in_progress")) {
    return {
      liveStatus,
      joinState: "in_progress",
      label: "In progress",
      reason: "This game is in progress — signups are closed.",
      locked: true,
      waitlistOpen: false,
    };
  }
  if (oldEndPassed(game, now)) {
    return {
      liveStatus,
      joinState: "old_end",
      label: "Signup closed",
      reason: "Signups closed at the end time this game had before it became an all-day game.",
      locked: true,
      waitlistOpen: false,
    };
  }
  if (game.joinsClosed) {
    return {
      liveStatus,
      joinState: "closed_by_host",
      label: "Signup closed",
      reason: "The host has closed joining for this game.",
      locked: true,
      waitlistOpen: true,
    };
  }
  const start = new Date(game.date).getTime();
  if (cutoffMin > 0 && !Number.isNaN(start) && now >= start - cutoffMin * 60_000) {
    return {
      liveStatus,
      joinState: "closed_cutoff",
      label: "Signup closed",
      reason: `Signups closed ${cutoffAmountLabel(cutoffMin)} before start.`,
      locked: true,
      waitlistOpen: true,
    };
  }
  if (opts.spotsLeft !== undefined && opts.spotsLeft <= 0) {
    return {
      liveStatus,
      joinState: "roster_full",
      label: "Roster full",
      reason: "The roster is full — no spots left.",
      locked: true,
      waitlistOpen: true,
    };
  }
  return {
    liveStatus,
    joinState: "open",
    label: "Open",
    reason: "",
    locked: false,
    waitlistOpen: false,
  };
}

/**
 * The gate for a viewer who can only get in by sending a request (to the host, or to a parent). The database takes no new
 * request once a game has started (validate_join_request), and an all-day game starts at midnight: say so, rather than
 * offer a request it refuses.
 */
export function gateForNewRequest(gate: JoinGate): JoinGate {
  if (gate.locked || gate.liveStatus !== "in_progress") return gate;
  return {
    ...gate,
    joinState: "closed_cutoff",
    label: "Signup closed",
    reason: "This game needs a request to join, and requests closed when its day began.",
    locked: true,
    waitlistOpen: false,
  };
}

/** Value equality for a resolved gate, so identical results don't re-render. */
function sameGate(a: JoinGate, b: JoinGate): boolean {
  return (
    a.liveStatus === b.liveStatus &&
    a.joinState === b.joinState &&
    a.label === b.label &&
    a.reason === b.reason &&
    a.locked === b.locked &&
    a.waitlistOpen === b.waitlistOpen
  );
}

/** Live-updating variant of `resolveJoinGate` (shares the 30s ticker). */
/**
 * What a page that has no game yet holds. Locked, so nothing can be joined
 * through it; pages return before drawing it, it only keeps the hook callable
 * above their early returns.
 */
const NO_GAME_GATE: JoinGate = {
  liveStatus: "scheduled",
  joinState: "closed_by_host",
  label: "Loading",
  reason: "This game has not loaded yet.",
  locked: true,
  waitlistOpen: false,
};

export function useJoinGate(game: Game | null | undefined, opts: JoinGateOptions = {}): JoinGate {
  const spotsLeft = opts.spotsLeft;
  const [gate, setGate] = useState<JoinGate>(() =>
    game ? resolveJoinGate(game, Date.now(), { spotsLeft }) : NO_GAME_GATE,
  );
  // Same rule as useLiveStatus: depend on the gate-relevant primitives, and
  // keep the previous gate object when nothing actually changed, so a caller
  // that recreates `game` each render can't spin an update loop.
  const gameRef = useRef(game);
  gameRef.current = game;
  const key = game
    ? [
        game.id,
        timesKey(game),
        game.status ?? "",
        (game as { cancelledAt?: string | null }).cancelledAt ?? "",
        game.joinsClosed ? 1 : 0,
        (game as { signupCutoffMin?: number }).signupCutoffMin ?? 0,
        spotsLeft ?? "",
      ].join("|")
    : "none";
  useEffect(() => {
    ensureTicker();
    const cb = () => {
      const current = gameRef.current;
      const next = current ? resolveJoinGate(current, Date.now(), { spotsLeft }) : NO_GAME_GATE;
      setGate((prev) => (sameGate(prev, next) ? prev : next));
    };
    cb();
    tickListeners.add(cb);
    return () => {
      tickListeners.delete(cb);
    };
  }, [key, spotsLeft]);
  return gate;
}

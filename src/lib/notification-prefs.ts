import { useCallback, useEffect, useSyncExternalStore } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  DEFAULT_NOTIF_PREFS,
  applyLocks,
  isAllowedIn,
  isLockedChannel,
  mergeNotifPrefs,
  type NotifCategory,
  type NotifChannel,
  type NotifPrefs,
} from "@/lib/notification-prefs-core";
import { onPersonGone } from "@/lib/per-user-state";
import { readUntilAnswered } from "@/lib/read-retry";

/**
 * Notification preferences — one canonical set of categories for the whole app.
 *
 * The rules (categories, defaults, locked channels, how stored prefs merge) live in
 * `notification-prefs-core.ts`, which the server uses too, and are re-exported here. This
 * file is the app's side: labels, the local copy, syncing with the backend, and the hooks.
 */
export * from "@/lib/notification-prefs-core";

export const CATEGORY_META: Record<
  NotifCategory,
  { label: string; description: string; lockedNote?: string }
> = {
  gameReminders: {
    label: "Game reminders",
    description:
      "Heads-up before a game you joined or host starts, so you don't miss it, and a nudge to mark who showed up after a game you hosted.",
  },
  gameUpdates: {
    label: "Game updates",
    description:
      "Changes to games you're part of (approvals, declines, join requests, players joining or leaving, the waitlist, time or venue changes, cancellations), availability posts you asked about, and announcements from your hosts and teams.",
  },
  nearbyGames: {
    label: "New nearby games",
    description: "When a new game is posted near you in a sport you play.",
  },
  messages: {
    label: "Messages",
    description: "New direct messages from players, hosts, trainers, and gyms.",
  },
  invitations: {
    label: "Invitations",
    description: "Invites to games, teams, gyms, and training sessions.",
  },
  payments: {
    label: "Payment updates",
    description:
      "When a host confirms or rejects your payment or reminds you to pay, or a player submits payment for your game.",
  },
  safety: {
    label: "Safety & security",
    description:
      "Reports and blocks about your account, moderation decisions, approvals your child is waiting for, and sign-in or security notices.",
    lockedNote:
      "In-app safety and security alerts always stay on so you never miss a moderation or account-security notice. You can still turn off push for them.",
  },
  social: {
    label: "Followers & highlights",
    description:
      "New followers, and comments or reactions on your posts, games and highlight reels.",
  },
  general: {
    label: "Other activity",
    description: "Account activity such as data exports and highlight processing results.",
  },
  marketing: {
    label: "Marketing & product news",
    description:
      "Occasional tips, feature announcements, and offers. Off unless you turn it on — never mixed with game, message, or safety alerts.",
  },
};

const KEY = "openrun.notifPrefs.v3";
const LEGACY_KEY = "openrun.notifPrefs.v2";

function readLocal(): NotifPrefs {
  if (typeof window === "undefined") return DEFAULT_NOTIF_PREFS;
  try {
    const raw = window.localStorage.getItem(KEY) ?? window.localStorage.getItem(LEGACY_KEY);
    if (!raw) return DEFAULT_NOTIF_PREFS;
    return mergeNotifPrefs(JSON.parse(raw) as Record<string, unknown>);
  } catch {
    return DEFAULT_NOTIF_PREFS;
  }
}

const listeners = new Set<() => void>();
let snap = JSON.stringify(readLocal());

/** Whether the member's saved settings have been read: the switches wait for "answered". */
export type NotifPrefsLoad = "loading" | "failed" | "answered";

/** What a change refused before the saved settings were read is thrown as: words, never a database's text. */
const NOTIF_PREFS_NOT_LOADED = "Couldn't load your notification settings. Please try again.";

/** Whose saved settings were read (or are being read), and how that read went. */
let loadFor: string | null = null;
let loadStatus: NotifPrefsLoad = "loading";
/** Bumped on every new read and on reset, so an older read or save never lands on a newer one. */
let loadGen = 0;
/**
 * What the server has for loadFor once it answered. Changes are built on this, never on the local
 * copy or the defaults.
 */
let stored: NotifPrefs | null = null;
/** Changes not yet saved, oldest first. The switches show them over `stored` until each save settles. */
let pending: Array<(prefs: NotifPrefs) => NotifPrefs> = [];
/** Saves run one at a time, in the order they were asked for. */
let saves: Promise<unknown> = Promise.resolve();

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
function getSnapshot() {
  return snap;
}
function getLoadStatus() {
  return loadStatus;
}
function getLoadFor() {
  return loadFor;
}
function setLoad(userId: string | null, status: NotifPrefsLoad) {
  loadFor = userId;
  loadStatus = status;
  listeners.forEach((l) => l());
}

function commit(next: NotifPrefs) {
  snap = JSON.stringify(applyLocks(next));
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(KEY, snap);
    } catch {
      /* ignore */
    }
  }
  listeners.forEach((l) => l());
}

export function getNotifPrefs(): NotifPrefs {
  return JSON.parse(snap) as NotifPrefs;
}

/** The saved settings with the changes still being saved on top: what the switches show. */
function showStoredAndPending() {
  if (stored) commit(pending.reduce((prefs, change) => change(prefs), stored));
}

/**
 * Turns one switch on or off and saves it. Resolves once the server has it. Rejects, with the
 * switch back on the saved value, when the save fails or the saved settings have not been read.
 */
export function setNotifPref(
  category: NotifCategory,
  channel: NotifChannel,
  value: boolean,
): Promise<void> {
  if (isLockedChannel(category, channel) && !value) return Promise.resolve();
  return changeNotifPrefs((prefs) => ({
    ...prefs,
    [category]: { ...prefs[category], [channel]: value },
  }));
}

/** Changes several switches at once (all on, all off, the defaults) in one save, as setNotifPref does. */
export function setNotifPrefs(change: (prefs: NotifPrefs) => NotifPrefs): Promise<void> {
  return changeNotifPrefs(change);
}

function changeNotifPrefs(change: (prefs: NotifPrefs) => NotifPrefs): Promise<void> {
  const userId = loadFor;
  const gen = loadGen;
  // Only onto the member's saved settings: before they are read, or when the read failed, nothing is changed or saved.
  // (`stored` is set only by an answered read, so the status check is a backstop.)
  if (loadStatus !== "answered" || !userId || !stored) {
    return Promise.reject(new Error(NOTIF_PREFS_NOT_LOADED));
  }
  // Its own entry, so the same change asked for twice settles twice.
  const step = (prefs: NotifPrefs) => change(prefs);
  pending.push(step);
  showStoredAndPending();
  const save = saves.then(async () => {
    if (gen !== loadGen || !stored) throw new Error(NOTIF_PREFS_NOT_LOADED);
    const next = applyLocks(step(stored));
    await saveToBackend(userId, next);
    if (gen === loadGen) stored = next;
  });
  saves = save.catch(() => {});
  return save.finally(() => {
    if (gen !== loadGen) return;
    pending = pending.filter((c) => c !== step);
    showStoredAndPending();
  });
}

async function saveToBackend(userId: string, prefs: NotifPrefs) {
  const { error } = await supabase
    .from("notification_preferences" as never)
    .upsert({ user_id: userId, prefs } as never, { onConflict: "user_id" });
  if (error) throw error;
}

export async function hydrateNotifPrefsFromBackend(userId: string) {
  if (loadFor === userId && loadStatus !== "failed") return;
  const gen = ++loadGen;
  stored = null;
  pending = [];
  setLoad(userId, "loading");
  try {
    const { data, error } = await supabase
      .from("notification_preferences" as never)
      .select("prefs")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    // The member is gone: nothing is saved for them either.
    if (gen !== loadGen) return;
    const prefs = (data as { prefs?: Record<string, unknown> } | null)?.prefs;
    let saved: NotifPrefs;
    if (prefs) {
      saved = mergeNotifPrefs(prefs);
    } else {
      // No row yet — seed with current local prefs so devices stay in sync going forward.
      saved = getNotifPrefs();
      await saveToBackend(userId, saved);
    }
    if (gen !== loadGen) return;
    stored = saved;
    commit(saved);
    setLoad(userId, "answered");
  } catch {
    if (gen === loadGen) setLoad(userId, "failed");
  }
}

export function resetNotifPrefsHydration() {
  loadGen += 1;
  stored = null;
  pending = [];
  setLoad(null, "loading");
}

/** Stops the alerts' read below, also between its tries. */
let stopAlertsRead = () => {};

/**
 * Reads the member's saved settings for the alerts that pop up on every page. They go by this device's copy until then,
 * and it may have none (a new device, or the member came back after a sign-out) or an old one (they changed a switch on
 * another device). Only that: the switches have their own read (`useHydrateNotifPrefs`), whose answer is the newer one,
 * and nothing is saved for a member who has no saved settings. Returns what stops it.
 */
export function readNotifPrefsForAlerts(userId: string): () => void {
  stopAlertsRead = readUntilAnswered(
    async (signal) => {
      const { data, error } = await supabase
        .from("notification_preferences" as never)
        .select("prefs")
        .eq("user_id", userId)
        .abortSignal(signal)
        .maybeSingle();
      if (error) throw error;
      return (data as { prefs?: Record<string, unknown> } | null)?.prefs;
    },
    (prefs) => {
      if (prefs && !stored) commit(mergeNotifPrefs(prefs));
    },
  );
  return stopAlertsRead;
}

// The settings read for one member are neither the next one's nor what a member with no saved
// settings starts from: this device keeps no copy of them.
onPersonGone(() => {
  snap = JSON.stringify(DEFAULT_NOTIF_PREFS);
  try {
    window.localStorage.removeItem(KEY);
    window.localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* ignore */
  }
  stopAlertsRead();
  resetNotifPrefsHydration();
});

export function useNotifPrefs(): NotifPrefs {
  const s = useSyncExternalStore(subscribe, getSnapshot, () => JSON.stringify(DEFAULT_NOTIF_PREFS));
  return JSON.parse(s) as NotifPrefs;
}

/**
 * Hook to hydrate prefs from the DB when a user is signed in. Mount on the Alerts tab.
 * `status` is "answered" only once this user's saved settings were read; `retry` reads them again.
 */
export function useHydrateNotifPrefs(userId: string | undefined | null): {
  status: NotifPrefsLoad;
  retry: () => void;
} {
  useEffect(() => {
    if (!userId) {
      resetNotifPrefsHydration();
      return;
    }
    void hydrateNotifPrefsFromBackend(userId);
  }, [userId]);
  const status = useSyncExternalStore(subscribe, getLoadStatus, () => "loading" as const);
  const forUser = useSyncExternalStore(subscribe, getLoadFor, () => null);
  const retry = useCallback(() => {
    if (userId) void hydrateNotifPrefsFromBackend(userId);
  }, [userId]);
  return { status: userId && forUser === userId ? status : "loading", retry };
}

export function isAllowed(type: string, channel: NotifChannel): boolean {
  return isAllowedIn(getNotifPrefs(), type, channel);
}

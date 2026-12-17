import { useCallback, useEffect, useRef, useState } from "react";
import "@/lib/feed-prefs.functions";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { readUntilAnswered } from "@/lib/read-retry";
import {
  claimFeedPrefsCopy,
  DEFAULT_PREFS,
  getFeedPrefsOwner,
  getFeedPrefsSnapshot,
  normalizeFeedPrefs,
  setFeedPrefsFor,
  useFeedPrefs,
  type FeedPrefs,
  type FeedView,
} from "@/lib/user-prefs-store";

/** How long a local change waits before it is saved, so a run of taps is saved once. */
export const FEED_PREFS_SAVE_DEBOUNCE_MS = 800;

/** How many saved views the list keeps, as FeedPreferencesSheet caps it when a view is saved: the oldest go. */
const SAVED_VIEWS_MAX = 12;

/** The fields taken whole by `mergeFirstRead`. Saved views are merged by id instead (`mergeSavedViews`). */
const WHOLE_FIELDS = (Object.keys(DEFAULT_PREFS) as (keyof FeedPrefs)[]).filter(
  (field) => field !== "savedViews",
);

/**
 * Each whole field of a normalized local copy, in the form compared to tell whether it changed during the first read.
 * Both copies are normalized first, so writing the same preferences back in another form (the feed writes back the
 * normalized copy) is not a change.
 */
function comparableFields(prefs: FeedPrefs): Record<string, string> {
  return Object.fromEntries(WHOLE_FIELDS.map((field) => [field, JSON.stringify(prefs[field])]));
}

/**
 * A saved view in the form compared to tell whether it changed during the first read: without its creation time, which
 * normalizing stamps with the current time on a view stored without one.
 */
function comparableView(view: FeedView): string {
  return JSON.stringify({ ...view, createdAt: "" });
}

/**
 * The saved views after the first read: the account's list, in its order, less each view deleted on this device while
 * the read was out, with each view saved or edited here meanwhile in its local form (one the account does not have
 * goes at the end), capped at SAVED_VIEWS_MAX. A view this device already had before the read and left alone is not
 * added: the account's list decides, as before. With no view saved, edited or deleted here, the account's list exactly.
 */
function mergeSavedViews(saved: FeedView[], sent: FeedView[], now: FeedView[]): FeedView[] {
  const before = new Map(sent.map((view) => [view.id, comparableView(view)]));
  const nowIds = new Set(now.map((view) => view.id));
  const deletedHere = new Set([...before.keys()].filter((id) => !nowIds.has(id)));
  const setHere = new Map(
    now
      .filter((view) => before.get(view.id) !== comparableView(view))
      .map((view) => [view.id, view]),
  );
  if (deletedHere.size === 0 && setHere.size === 0) return saved;
  const kept = saved
    .filter((view) => !deletedHere.has(view.id))
    .map((view) => setHere.get(view.id) ?? view);
  const keptIds = new Set(kept.map((view) => view.id));
  const added = [...setHere.values()].filter((view) => !keptIds.has(view.id));
  return [...kept, ...added].slice(-SAVED_VIEWS_MAX);
}

/**
 * The preferences the feed takes when the account's first read answers with its saved row, on a local copy that was
 * never synced or was last synced for this account when the read was sent: the saved ones, except what was set on this
 * device while the read was out, which keeps the value set here. On any other copy the feed takes the saved ones
 * exactly, and this is not used.
 *
 * `sent` is the local copy as stored when the read was sent, `now` as stored when it answered. Each top-level field
 * (the sports list, the distance, the unit, the sort, the price and ownership filters, the section toggles, the active
 * view) is taken whole: one changed here keeps its local value, every other one is the saved value. Saved views are
 * merged by id (`mergeSavedViews`), so a view saved here during the read is added to the account's views instead of
 * replacing them.
 */
export function mergeFirstRead(saved: FeedPrefs, sent: unknown, now: unknown): FeedPrefs {
  const sentPrefs = normalizeFeedPrefs(sent);
  const local = normalizeFeedPrefs(now);
  const before = comparableFields(sentPrefs);
  const after = comparableFields(local);
  const changed = WHOLE_FIELDS.filter((field) => after[field] !== before[field]);
  return {
    ...saved,
    ...Object.fromEntries(changed.map((field) => [field, local[field]])),
    savedViews: mergeSavedViews(saved.savedViews, sentPrefs.savedViews, local.savedViews),
  };
}

/** The account's saved row (prefs with its saved views), or null when it has none. Throws when the read fails. */
async function readRemotePrefs(
  userId: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase
    .from("feed_preferences")
    .select("prefs, saved_views, updated_at")
    .eq("user_id", userId)
    .abortSignal(signal)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return {
    ...((data.prefs ?? {}) as Record<string, unknown>),
    savedViews: data.saved_views ?? [],
  };
}

async function writeRemotePrefs(userId: string, prefsJson: string) {
  const parsed = JSON.parse(prefsJson) as Record<string, unknown>;
  const savedViews = Array.isArray(parsed.savedViews) ? parsed.savedViews : [];
  delete parsed.savedViews;

  const { error } = await supabase.from("feed_preferences").upsert(
    {
      user_id: userId,
      prefs: parsed as Json,
      saved_views: savedViews as Json,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );

  if (error) throw error;
  return { ok: true };
}

/**
 * Saves the copy for the account it was made for, only while the browser client still holds that account: the client
 * can move to another account before the page's session catches up. Used for every save, including a change that was
 * still in its wait when the feed closed.
 */
async function saveWhileClientHolds(userId: string, prefsJson: string) {
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id !== userId) return;
    await writeRemotePrefs(userId, prefsJson);
  } catch {
    // Offline or transient failure: the next local change saves the whole copy again.
  }
}

/**
 * Keeps feed preferences in sync with the signed-in user's account row.
 * localStorage stays the source of truth for rendering (and the only store for
 * signed-out visitors); on sign-in we pull the remote copy, then mirror any
 * later local change back with a short debounce.
 *
 * The account's first read on this page is tried until it answers (src/lib/read-retry.ts), whatever happens to the
 * local copy meanwhile: the profile's sports applied by useProfileSportDefault, a `?sport=` link, a tapped chip, a
 * saved view, a token refresh. Until it answers nothing is saved for that account, so a failed or slow read never
 * writes this device's copy over the saved row. What the answer does depends on whose copy the local one was when the
 * read was sent:
 * - a copy never synced, or last synced for this account. No row (first device for this account): the local copy, as
 *   it is when the read answers, is adopted and saved. A row: the saved preferences replace the local copy, except
 *   what was set on this device while the read was out, which keeps the value set here (`mergeFirstRead`): a field
 *   changed here keeps its local value, and a view saved, edited or deleted here is merged into the account's saved
 *   views by id. The result is saved when it differs from the row. With nothing set during the read this is the saved
 *   row exactly, as before. A field changed during the read keeps the value it was given here; the change is not
 *   replayed on top of the saved value. A write that sets a value (the profile's sports, a `?sport=` link, a sort) ends
 *   the same as if it had come just after the answer; a chip tapped during the read keeps the list it made from the
 *   local copy, without the saved row's sports.
 * - a copy last synced for another account on this device (a shared device), or whose owner cannot be read. Nothing
 *   set on this device while the read was out is kept, as it was set in that copy: a row gives the account its row
 *   exactly, and the answer alone saves nothing; with no row, the account starts from the defaults exactly, saved as
 *   its first row. The feed then shows that.
 * Whose copy the local one is (`getFeedPrefsOwner`) is taken with it when the read is sent: the store keeps the owner
 * with the copy, in memory and in the same stored value, so a refused write or another tab never makes this page's copy
 * look like this account's or like one never synced. The copy is then claimed for this account (`claimFeedPrefsCopy`):
 * one never synced becomes this account's, and one last synced for another account becomes one whose owner cannot be
 * read. So what is set while the read is out, or after a read that never answers, is never adopted by another account
 * with no saved row on this device, neither the next account nor the one whose copy it was. Screens that change the
 * copy without this sync (onboarding, profile edit) claim it the same way before they write it, and do both only while
 * the browser client still holds the account their save was made for (`setFeedPrefsWhileClientHolds`). A write of
 * theirs that lands while the read is out counts as set during the read.
 * The answer is recorded, and a first row is saved, even when this browser's storage refuses the local write: the
 * store keeps the copy, as this account's, in memory for the page, and the stored copy keeps the owner it had.
 * Every later local change is saved, after the wait, or at once when the feed closes during the wait; either way only
 * while the browser client still holds the same account. An answer for an account that is no longer the signed-in one
 * is dropped: the next account's own read decides. A change still in its wait at a sign-out or an account switch is
 * dropped too.
 */
export function useFeedPrefsSync() {
  const { user, session, loading } = useAuth();
  const prefs = useFeedPrefs();
  const json = JSON.stringify(prefs);
  const userId = user?.id ?? null;

  /** The account whose first read has answered on this page. Nothing is saved for any other. */
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  /** What the account's row holds as far as this page knows: after its first read, then after each save. */
  const lastSynced = useRef<string>("");
  /** A change still in its wait, for the signed-in account after its first read answered. */
  const pending = useRef<{ userId: string; json: string } | null>(null);

  // Looked up through a ref, so a token refresh (a new `session`) never restarts or cancels a read that is out.
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  const getLiveAccessToken = useCallback(async (expectedUserId: string) => {
    const current = sessionRef.current;
    if (current?.access_token && current.user?.id === expectedUserId) {
      return current.access_token;
    }
    const { data } = await supabase.auth.getSession();
    if (data.session?.access_token && data.session.user?.id === expectedUserId) {
      return data.session.access_token;
    }
    return null;
  }, []);

  const save = useCallback(
    async (forUserId: string, prefsJson: string) => {
      try {
        if (!(await getLiveAccessToken(forUserId))) return;
      } catch {
        // Offline or transient failure: the next local change saves the whole copy again.
        return;
      }
      await saveWhileClientHolds(forUserId, prefsJson);
    },
    [getLiveAccessToken],
  );

  useEffect(() => {
    if (loading) return;
    lastSynced.current = "";
    setAnsweredFor(null);
    if (!userId) return;
    const sent = getFeedPrefsSnapshot();
    const owner = getFeedPrefsOwner();
    const otherAccountsCopy = owner !== null && owner !== userId;
    // A copy never synced is this account's from now on, so what it sets is never adopted by another account, even
    // when this read never answers. Another account's copy becomes one whose owner cannot be read, so what this account
    // sets in it is not adopted by that account either. The owner taken above still decides this read's answer.
    claimFeedPrefsCopy(userId);
    return readUntilAnswered(
      async (signal) => {
        if (!(await getLiveAccessToken(userId))) throw new Error("No session for this account yet");
        const row = await readRemotePrefs(userId, signal);
        // A sign-out or an account switch while the read was out: this answer is not the signed-in account's.
        const { data } = await supabase.auth.getSession();
        if (data.session?.user?.id !== userId) {
          throw new Error("The account changed during the read");
        }
        return row;
      },
      (row) => {
        const now = getFeedPrefsSnapshot();
        if (!row) {
          // First device for this account. The local copy, as it is now, is adopted when it was never synced or was
          // last synced for this account. One last synced for another account on this device, or whose owner cannot
          // be read, is not, nor is anything set in it while this read was out: this account starts from the defaults.
          const adopted = otherAccountsCopy
            ? normalizeFeedPrefs(DEFAULT_PREFS)
            : normalizeFeedPrefs(now);
          // Stored as adopted, so a view stored without a creation time keeps the one stamped here and the next render
          // is not taken for a change.
          setFeedPrefsFor(userId, adopted);
          const adoptedJson = JSON.stringify(adopted);
          lastSynced.current = adoptedJson;
          setAnsweredFor(userId);
          void save(userId, adoptedJson);
          return;
        }
        const saved = normalizeFeedPrefs(row);
        lastSynced.current = JSON.stringify(saved);
        // On another account's copy, or one whose owner cannot be read, the row exactly: nothing set here while this
        // read was out is kept, and the answer alone saves nothing. Otherwise the row, with what was set here
        // meanwhile (`mergeFirstRead`).
        const next = otherAccountsCopy ? saved : mergeFirstRead(saved, sent, now);
        setFeedPrefsFor(userId, next);
        setAnsweredFor(userId);
      },
    );
  }, [getLiveAccessToken, loading, save, userId]);

  useEffect(() => {
    // Any change still waiting belongs to the state this effect last ran for: a sign-out or an account switch drops it.
    pending.current = null;
    if (loading || !userId || answeredFor !== userId) return;
    if (json === lastSynced.current) return;
    pending.current = { userId, json };
    const t = setTimeout(() => {
      pending.current = null;
      lastSynced.current = json;
      void save(userId, json);
    }, FEED_PREFS_SAVE_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [answeredFor, json, loading, save, userId]);

  // When the feed closes: a change still in its wait is saved now rather than lost (`saveWhileClientHolds`).
  useEffect(
    () => () => {
      const left = pending.current;
      pending.current = null;
      if (left) void saveWhileClientHolds(left.userId, left.json);
    },
    [],
  );
}

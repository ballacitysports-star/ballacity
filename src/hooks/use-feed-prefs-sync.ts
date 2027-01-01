import { useCallback, useEffect, useRef, useState } from "react";
import "@/lib/feed-prefs.functions";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { takeFeedSportMark } from "@/lib/default-sports";
import { readUntilAnswered } from "@/lib/read-retry";
import {
  claimFeedPrefsCopy,
  DEFAULT_PREFS,
  getFeedPrefsOwner,
  getFeedPrefsSnapshot,
  getFeedPrefsSyncedFor,
  normalizeFeedPrefs,
  recordFeedPrefsSynced,
  setFeedPrefs,
  setFeedPrefsFor,
  useFeedPrefs,
  type FeedPrefs,
  type FeedView,
} from "@/lib/user-prefs-store";

/** How long a local change waits before it is saved, so a run of taps is saved once. */
export const FEED_PREFS_SAVE_DEBOUNCE_MS = 800;

/** How many saved views the list keeps, as FeedPreferencesSheet caps it when a view is saved: the oldest go. */
const SAVED_VIEWS_MAX = 12;

/**
 * The fields taken whole by `mergeFirstRead`, each by itself. Saved views are merged by id instead (`mergeSavedViews`),
 * and the sports and the order each go with whether they were picked (`keepsPickHere`).
 */
const WHOLE_FIELDS = (Object.keys(DEFAULT_PREFS) as (keyof FeedPrefs)[]).filter(
  (field) => field !== "savedViews" && field !== "preferredSports" && field !== "sortBy",
);

/**
 * Each whole field of a normalized local copy, in the form compared to tell whether it was changed on this device
 * (`mergeFirstRead`). Both copies are normalized first, so writing the same preferences back in another form (the feed
 * writes back the normalized copy) is not a change.
 */
function comparableFields(prefs: FeedPrefs): Record<string, string> {
  return Object.fromEntries(WHOLE_FIELDS.map((field) => [field, JSON.stringify(prefs[field])]));
}

/**
 * A saved view in the form compared to tell whether it was changed on this device: without its creation time, which
 * normalizing stamps with the current time on a view stored without one.
 */
function comparableView(view: FeedView): string {
  return JSON.stringify({ ...view, createdAt: "" });
}

/**
 * The saved views after the first read: the account's list, in its order, less each view deleted on this device, with
 * each view saved or edited here in its local form (one the account does not have goes at the end), capped at
 * SAVED_VIEWS_MAX. `baselines` are the lists `now` is compared with (`mergeFirstRead`): a view is deleted here when one
 * of them has it and `now` does not, and saved or edited here when `now` has it in a form that differs from its form in
 * one of them (or one of them does not have it). A view that every baseline has in the form `now` has, left alone here,
 * is not added: the account's list decides, as before. With no view saved, edited or deleted here, the account's list
 * exactly.
 */
function mergeSavedViews(saved: FeedView[], baselines: FeedView[][], now: FeedView[]): FeedView[] {
  const before = baselines.map(
    (views) => new Map(views.map((view) => [view.id, comparableView(view)])),
  );
  const nowIds = new Set(now.map((view) => view.id));
  const deletedHere = new Set(
    before.flatMap((views) => [...views.keys()]).filter((id) => !nowIds.has(id)),
  );
  const setHere = new Map(
    now
      .filter((view) => before.some((views) => views.get(view.id) !== comparableView(view)))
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

/** The two settings that are only the person's own once picked, each with its mark. */
const PICKS = {
  sports: { value: "preferredSports", mark: "sportsPicked" },
  sort: { value: "sortBy", mark: "sortPicked" },
} as const;

/**
 * Whether the first read leaves the sports, or the order, set on this device rather than the row's. Each goes with
 * whether it was picked (`sportsPicked`, `sortPicked`). Where only one of the two was, that one stays: the other follows
 * the profile, is the default, or was saved by a feed that did not know of the pick. One set here while the read was out
 * still replaces the row's pick, as it is what this device was just asked for. Where both or neither were picked, the one
 * changed on this device stays, as for any other field, and so does one picked while the read was out, also when that is
 * what the copy had ("All sports" on a new device).
 */
function keepsPickHere(
  { value, mark }: (typeof PICKS)[keyof typeof PICKS],
  saved: FeedPrefs,
  local: FeedPrefs,
  baselines: FeedPrefs[],
): boolean {
  const differsFrom = (before: FeedPrefs) =>
    JSON.stringify(local[value]) !== JSON.stringify(before[value]);
  const [sent] = baselines;
  if (local[mark] && !saved[mark]) return true;
  if (saved[mark] && !local[mark]) return differsFrom(sent);
  return baselines.some(differsFrom) || (local[mark] === true && !sent[mark]);
}

/**
 * The preferences the feed takes when the account's first read answers with its saved row, on a local copy that was
 * never synced or was last synced for this account when the read was sent: the saved ones, except what was changed on
 * this device, which keeps the value set here. On any other copy the feed takes the saved ones exactly, and this is not
 * used.
 *
 * `now` is the local copy as stored when the read answered. It is compared with two values taken when the read was
 * sent: `sent`, the local copy as stored then, and `synced`, the copy's synced value (`getFeedPrefsSyncedFor`) on this
 * account's own copy that has one, else null. The synced value is what the row held when the copy last matched it (the
 * row a first read answered with, or the value of the last save the server accepted). A field of `now` that differs
 * from either was changed on this device, and keeps its local value:
 * - one that differs from `sent` was changed while the read was out, even back to the value the row last held;
 * - one that differs from `synced` was changed since the copy last matched the row, on this page or on an earlier page
 *   whose save never reached the account (the page was reloaded or closed during the save's wait, or the save failed
 *   or never answered).
 * With no synced value (a copy never synced, or this account's copy stored by an earlier build), only what was changed
 * while the read was out is kept, as before.
 *
 * Each top-level field (the distance, the unit, the price and ownership filters, the section toggles, the active view)
 * is taken whole: one changed here keeps its local value, every other one is the saved value, including a value another
 * device saved for it since. The sports list and the order are taken whole too, by whether they were picked first
 * (`keepsPickHere`). Saved views are merged by id against the same two values (`mergeSavedViews`), so a view saved,
 * edited or deleted here stays so, and the account's other views stay as the row has them.
 */
export function mergeFirstRead(
  saved: FeedPrefs,
  sent: unknown,
  now: unknown,
  synced: FeedPrefs | null = null,
): FeedPrefs {
  const local = normalizeFeedPrefs(now);
  const baselines = (synced === null ? [sent] : [sent, synced]).map((value) =>
    normalizeFeedPrefs(value),
  );
  const after = comparableFields(local);
  const before = baselines.map((value) => comparableFields(value));
  const changed = WHOLE_FIELDS.filter((field) =>
    before.some((fields) => fields[field] !== after[field]),
  );
  return {
    ...saved,
    ...Object.fromEntries(changed.map((field) => [field, local[field]])),
    preferredSports: (keepsPickHere(PICKS.sports, saved, local, baselines) ? local : saved)
      .preferredSports,
    sortBy: (keepsPickHere(PICKS.sort, saved, local, baselines) ? local : saved).sortBy,
    savedViews: mergeSavedViews(
      saved.savedViews,
      baselines.map((value) => value.savedViews),
      local.savedViews,
    ),
    // A pick made on any device stays one, with what was picked (`keepsPickHere`).
    ...(local.sportsPicked ? { sportsPicked: true as const } : {}),
    ...(local.sortPicked ? { sortPicked: true as const } : {}),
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
 * can move to another account before the page's session catches up. Used for every save: a change after its wait, a
 * change still in its wait when the feed closed, and the first row of an account that had none. Returns whether the
 * server accepted it. Only then is the value saved recorded as the copy's synced value (`recordFeedPrefsSynced`), and
 * only while the copy is still that account's. A save that is not sent, fails or never answers records nothing, so
 * the account's next first read on this device keeps what it carried and saves it again.
 */
async function saveWhileClientHolds(userId: string, prefsJson: string): Promise<boolean> {
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id !== userId) return false;
    await writeRemotePrefs(userId, prefsJson);
  } catch {
    // Offline or transient failure: the next local change saves the whole copy again.
    return false;
  }
  recordFeedPrefsSynced(userId, normalizeFeedPrefs(JSON.parse(prefsJson)));
  return true;
}

/**
 * Keeps feed preferences in sync with the signed-in user's account row.
 * localStorage stays the source of truth for rendering (and the only store for
 * signed-out visitors); on sign-in we pull the remote copy, then mirror any
 * later local change back with a short debounce.
 *
 * The account's first read on this page is tried until it answers (src/lib/read-retry.ts), whatever happens to the
 * local copy meanwhile: a tapped chip, an order picked in the filters, a saved view, a token refresh. Until it answers
 * nothing is saved for that account, so a failed or slow read never writes this device's copy over the saved row, and
 * the profile's sports are not applied either (`useFeedSportDefault`, which this hook's answer tells when to start):
 * the row says whether the person picked their own. What the answer does depends on whose copy the local one was when
 * the read was sent:
 * - a copy never synced, or last synced for this account. No row (first device for this account): the local copy, as
 *   it is when the read answers, is adopted and saved. A row: the saved preferences replace the local copy, except
 *   what was changed on this device, which keeps the value set here (`mergeFirstRead`): a field changed here keeps its
 *   local value, and a view saved, edited or deleted here is merged into the account's saved views by id. Changed here
 *   means changed while the read was out, or, on this account's own copy that has a synced value (below), changed since
 *   the copy last matched the row. The second includes a change made on an earlier page whose save never reached the
 *   account: a chip tapped less than FEED_PREFS_SAVE_DEBOUNCE_MS before a reload or before the tab was closed (a page
 *   that unloads runs no cleanup, so the wait never ends), or a change whose save failed or was still out when the
 *   feed closed. On a copy never synced, or this account's copy without a synced value (stored by an earlier build),
 *   only a change made while the read was out counts, as before. The result is saved when it differs from the row.
 *   With nothing changed here, this is the saved row exactly, so a field another device changed since is taken from
 *   the row. A field changed here keeps the value it was given here; the change is not replayed on top of the saved
 *   value. A write during the read that gives a field a value it did not have when the read was sent (a distance, an
 *   order) ends the same as if it had come just after the answer, even when that value is the one the row last held; a
 *   chip tapped during the read keeps the list it made from the local copy, without the saved row's sports.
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
 * not saved then; it stays in the copy, so the same account's next first read on this device keeps it and saves it,
 * unless another account's read claimed the copy in between (which clears the synced value).
 *
 * The synced value (`getFeedPrefsSyncedFor`) is what the account's row held when the copy and the row last matched. The
 * store keeps it with the copy, for the copy's owner only, in the same stored value, and clears it whenever the owner
 * changes. It is never part of the copy readers get and never saved. It is recorded:
 * - when a row answers: the row (normalized), in the same write that sets the copy, on any copy;
 * - when no row answers: the value adopted (or the defaults), at once, before its save answers;
 * - after each save the server accepted (`saveWhileClientHolds`), whichever path sent it: the value saved, only while
 *   the copy is still that account's. A save that is not sent, fails or never answers records nothing.
 * Known limits:
 * - A save that reached the account but whose answer never came back leaves the synced value older, so on the next
 *   load this device's value for the fields it changed wins over a newer value another device saved for them since.
 *   The same holds when this browser's storage refused the write that recorded the synced value.
 * - Two saves out at once can answer out of order; the synced value is then the value of the one that answered last.
 * - Fields are taken whole: a sports list changed here keeps this device's whole list, without a sport another device
 *   added to the same list.
 * - A feed already open when the sports or the order are picked on another device saves its whole copy with its next
 *   change, without that pick. The device that made the pick puts it back when its feed next opens (`keepsPickHere`).
 * - Each tab keeps its own copy and synced value; the last tab to write stores its own pair.
 * - A write during the read that sets a field to the value it already had, which is also the value the row last held
 *   as far as this device knows, is no change: that field takes the row's value, which differs when another device
 *   changed it since. Picking the order the copy already has is such a write. (What a link asks for is never written to
 *   the copy: `useShownFeedPrefs`.)
 * - After a rollback to an older build and back, what that build changed or saved in the copy counts as changed here
 *   (`getFeedPrefsOwner`); with a build from before the owner field, that can be another account's values.
 * - A change made while no account is signed in, on a copy last synced for an account, counts as changed here for that
 *   account on its next first read. The feed itself does not do this: PreviewGate mounts its page, with its controls,
 *   only while an account is signed in.
 *
 * Returns whether the signed-in account's first read has answered.
 */
export function useFeedPrefsSync(): boolean {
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
    const owner = getFeedPrefsOwner();
    const otherAccountsCopy = owner !== null && owner !== userId;
    // A pick an earlier build marked on this device moves into the copy it was made in, where this build keeps it.
    if (takeFeedSportMark()) setFeedPrefs({ ...getFeedPrefsSnapshot(), sportsPicked: true });
    // The copy as it is now, and what the account's row held when this copy last matched it (on this account's own
    // copy that has one, else null). A field of the copy that differs from either when the read answers was changed on
    // this device, while the read was out or since the copy last matched the row, and keeps this device's value
    // (`mergeFirstRead`).
    const sent = getFeedPrefsSnapshot();
    const synced = getFeedPrefsSyncedFor(userId);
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
          // is not taken for a change. It is also recorded as the synced value at once, before its save answers: the
          // synced value is only ever compared with a row, and a row read later came from a save made here or from
          // another device, whose fields this device then takes unless it changed them since.
          setFeedPrefsFor(userId, adopted, adopted);
          const adoptedJson = JSON.stringify(adopted);
          lastSynced.current = adoptedJson;
          setAnsweredFor(userId);
          void save(userId, adoptedJson);
          return;
        }
        const saved = normalizeFeedPrefs(row);
        lastSynced.current = JSON.stringify(saved);
        // On another account's copy, or one whose owner cannot be read, the row exactly: nothing set here is kept, and
        // the answer alone saves nothing. Otherwise the row, with what was changed here while the read was out or since
        // the copy last matched the row (`mergeFirstRead`). Either way the row is recorded as the synced value, in the
        // same write as the copy.
        const next = otherAccountsCopy ? saved : mergeFirstRead(saved, sent, now, synced);
        setFeedPrefsFor(userId, next, saved);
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

  return userId !== null && answeredFor === userId;
}

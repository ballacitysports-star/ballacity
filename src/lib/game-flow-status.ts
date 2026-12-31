import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import {
  getGamePaymentSettings,
  getMyJoinRequest,
  listMySubmissionsForGame,
  type GamePaymentSettings,
  type JoinRequest,
  type PaymentSubmission,
} from "@/lib/payments";

export type PlayerFlowStatus =
  | "none"
  | "requested"
  | "approved"
  | "payment_pending"
  | "payment_submitted"
  | "payment_rejected"
  | "payment_verified"
  | "confirmed"
  | "rejected";

export type FlowTone = "muted" | "info" | "warning" | "success" | "destructive";

export type FlowStepMeta = {
  label: string;
  short: string;
  tone: FlowTone;
  description: string;
};

export const FLOW_META: Record<PlayerFlowStatus, FlowStepMeta> = {
  none: {
    label: "Not joined",
    short: "Not joined",
    tone: "muted",
    description: "You haven't joined this game yet.",
  },
  requested: {
    label: "Request Sent",
    short: "Requested",
    tone: "muted",
    description: "Waiting for the host to review your request.",
  },
  approved: {
    label: "Approved",
    short: "Approved",
    tone: "info",
    description: "The host approved you — you're on the roster.",
  },
  payment_pending: {
    label: "Approved · Pay Host to Lock Spot",
    short: "Pay",
    tone: "warning",
    description: "Approved. Pay the host and submit proof to lock your spot.",
  },
  payment_submitted: {
    label: "Verifying with Host",
    short: "Verifying",
    tone: "info",
    description: "Payment sent. The host is reviewing your proof.",
  },
  payment_rejected: {
    label: "Payment declined",
    short: "Retry",
    tone: "destructive",
    description: "The host rejected your payment. Resubmit to keep your spot.",
  },
  payment_verified: {
    label: "You're In!",
    short: "Paid",
    tone: "success",
    description: "Payment verified — your spot is confirmed.",
  },
  confirmed: {
    label: "You're In!",
    short: "Confirmed",
    tone: "success",
    description: "You're on the roster. See you at the game!",
  },
  rejected: {
    label: "Not approved",
    short: "Declined",
    tone: "destructive",
    description: "The host declined your request.",
  },
};

/**
 * FLOW_META.payment_verified for a player whose verified payment did not (or not yet) give them a place: the roster
 * read of the same answer found no row for them. The server can verify a payment and still not place the player (game
 * full, ended or closed, a host's block, a failed placement), and a host can remove a paid player. Wording only: the
 * status stays payment_verified, so no action, gate, tone, icon or data attribute follows it.
 */
const VERIFIED_NOT_PLACED: FlowStepMeta = {
  label: "Paid · Not on the roster",
  short: "Paid",
  tone: "success",
  description: "Payment verified. You're not on the roster.",
};

/** FLOW_META.payment_verified when the roster place is not known: it claims neither a place nor its absence. */
const VERIFIED_PLACE_UNKNOWN: FlowStepMeta = {
  label: "Paid",
  short: "Paid",
  tone: "success",
  description: "Payment verified.",
};

/**
 * The words for `status`. A verified payment says "You're In!" only when the answer that saw it also found the player
 * on the roster (`onRoster` true); false says they are not on it, and null or undefined (not known) claims neither.
 * Every other status keeps its FLOW_META entry, the same object, whatever `onRoster` is.
 */
export function flowMeta(
  status: PlayerFlowStatus,
  onRoster: boolean | null | undefined,
): FlowStepMeta {
  if (status !== "payment_verified" || onRoster === true) return FLOW_META[status];
  return onRoster === false ? VERIFIED_NOT_PLACED : VERIFIED_PLACE_UNKNOWN;
}

/** The one-line status for a verified payment (the game page's paid status strip, the pay page's indicator). */
export function verifiedStatusLine(onRoster: boolean | null | undefined): string {
  if (onRoster === true) return "You're in! Payment confirmed";
  if (onRoster === false) return "Payment confirmed · Not on the roster";
  return "Payment confirmed";
}

/** The game page's paid approval banner for a verified payment. */
export function verifiedBannerCopy(onRoster: boolean | null | undefined): {
  title: string;
  body: string;
} {
  if (onRoster === true) {
    return { title: "You're in! Payment confirmed", body: "You're all set. See you at the game!" };
  }
  if (onRoster === false) {
    return {
      title: "Payment confirmed · Not on the roster",
      body: "You don't have a spot on the roster.",
    };
  }
  return { title: "Payment confirmed", body: "Your payment for this game is confirmed." };
}

export const FLOW_STEPS: PlayerFlowStatus[] = [
  "requested",
  "approved",
  "payment_pending",
  "payment_submitted",
  "payment_verified",
];

export function computePlayerFlowStatus(input: {
  joinRequest: JoinRequest | null;
  submissions: PaymentSubmission[];
  settings: GamePaymentSettings | null;
  isJoined: boolean;
}): PlayerFlowStatus {
  const { joinRequest, submissions, settings, isJoined } = input;
  // Host approval is the default: a game with no saved settings row is
  // treated as request-to-join.
  const requiresApproval = settings ? !!settings.requires_approval : true;
  const isPaid = !!settings && Number(settings.entry_fee ?? 0) > 0;
  const latest = submissions[0] ?? null;

  // On an open game (requires_approval false) the host never answers a request: a guarded minor's request to their
  // parent stays "pending" (or "rejected" after the parent's no) while they pay and join. Once a payment is under way,
  // or they are on the roster, that request no longer says where they stand, so the payment and the roster do.
  const openGame = !!settings && settings.requires_approval === false;
  const underWay = isJoined || (!!latest && latest.status !== "rejected");
  const requestDecides = !(openGame && underWay);

  if (requestDecides && joinRequest?.status === "rejected") return "rejected";
  if (requestDecides && joinRequest?.status === "pending") return "requested";

  const approved = joinRequest?.status === "approved";

  if (isPaid) {
    if (latest?.status === "verified") return "payment_verified";
    if (latest?.status === "pending") return "payment_submitted";
    if (latest?.status === "rejected") return "payment_rejected";
    // No submission yet.
    if (requiresApproval && !approved) return "none";
    return "payment_pending";
  }

  if (requiresApproval) {
    return approved ? "confirmed" : "none";
  }

  return isJoined ? "confirmed" : "none";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Games hosted in the app get a text id such as `host-mvli8nwx-l71w`; every game
// stored today has one, and none is a UUID. Anything else (a sample card, a
// demo id) is not a game the database knows, so nothing is looked up for it.
const HOSTED_GAME_ID_RE = /^host-[a-z0-9]+-[a-z0-9]+$/i;
/** True when the id can name a stored game, so its status can be looked up. */
export function isGameId(id: string | null | undefined): id is string {
  return typeof id === "string" && (UUID_RE.test(id) || HOSTED_GAME_ID_RE.test(id));
}

type FlowInputs = {
  settings: GamePaymentSettings | null;
  joinRequest: JoinRequest | null;
  submissions: PaymentSubmission[];
  isJoined: boolean;
  rowIds: string[];
};

/** Thrown by assertSessionIs: the stored session could not be read, or it was not the viewer's. */
class SessionCheckError extends Error {}

/**
 * Throws a SessionCheckError unless the stored session is `userId`'s. A session that cannot be read (an access token
 * that has expired and whose refresh failed) does not make every read below fail: getMyJoinRequest finds no viewer and
 * answers "no request" (listMySubmissionsForGame throws instead), and supabase-js sends the other two with the
 * anonymous key, which row-level security answers with no rows. Read as an answer, that would show "not joined" to a
 * player who is in.
 */
async function assertSessionIs(userId: string): Promise<void> {
  const { data, error } = await supabase.auth.getSession().catch((cause: unknown) => {
    throw new SessionCheckError("The session could not be read.", { cause });
  });
  if (error) throw new SessionCheckError("The session could not be read.", { cause: error });
  if (data?.session?.user?.id !== userId) {
    throw new SessionCheckError("The session is not the viewer's.");
  }
}

/**
 * Reads everything the viewer's flow status is computed from. Rejects when any of the four reads throws or answers
 * with an error: a failed read says nothing about the rows, and taken as "no settings", "no request", "no payment" or
 * "not on the roster" it would replace a known status with a wrong one (a verified payment shown as still to pay, an
 * unpaid spot on a paid game shown as in). The caller keeps what it last showed instead.
 *
 * It rejects too, with a SessionCheckError, when the session is not the viewer's before or after the reads. Each of
 * the four looks the session up again on its own, so the two checks cannot prove that every one of them used it. They
 * make it likely: the four look it up right after the first check (outside the editor's preview, from localStorage,
 * with no request in between unless the token needs refreshing), and the second check catches a session that ended
 * while they were out. On a device whose clock is far enough ahead that every lookup refreshes the token, the two
 * checks add up to two refreshes to each read.
 */
async function fetchFlowInputs(gameId: string, userId: string): Promise<FlowInputs> {
  await assertSessionIs(userId);
  const [settings, joinRequest, submissions, participantRowId] = await Promise.all([
    getGamePaymentSettings(gameId),
    getMyJoinRequest(gameId),
    listMySubmissionsForGame(gameId),
    (async () => {
      const res = await supabase
        .from("game_participants")
        .select("id")
        .eq("game_id", gameId)
        .eq("user_id", userId)
        .maybeSingle();
      // supabase-js answers a failed query with `error` set rather than throwing.
      if (res.error) throw res.error;
      return (res.data as { id?: string } | null)?.id ?? null;
    })(),
  ]);
  await assertSessionIs(userId);
  // Ids of the viewer's own rows for this game, so a realtime DELETE (which
  // carries only the row id) can be recognised as one of them. Only
  // game_participants DELETEs reach useMyFlowStatus's filtered channel, though:
  // see the note there.
  const rowIds = [joinRequest?.id, participantRowId, ...submissions.map((s) => s.id)].filter(
    (id): id is string => typeof id === "string",
  );
  return { settings, joinRequest, submissions, isJoined: participantRowId !== null, rowIds };
}

/** Does this realtime change concern the viewer's rows for `gameId`? */
export function flowChangeConcernsGame(
  payload: { eventType?: string; new?: unknown; old?: unknown },
  gameId: string,
  knownRowIds: ReadonlySet<string>,
): boolean {
  // supabase-js hands a DELETE an empty `new` ({}), not null, and the `old` of
  // a table with row-level security holds only the primary key. So read the
  // row the event is about, and fall back to recognising its id.
  const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as {
    id?: string;
    game_id?: string;
  } | null;
  if (!row) return false;
  if (row.game_id !== undefined) return row.game_id === gameId;
  return !!row.id && knownRowIds.has(row.id);
}

// Mounted hooks by game, so the page can ask them to re-read after it changes
// the viewer's rows itself (see refreshMyFlowStatus).
const flowReloaders = new Map<string, Set<() => void>>();

/**
 * Re-read the viewer's flow status for `gameId` in every mounted
 * useMyFlowStatus. Call after the viewer's own action changed their request,
 * payment or roster rows (leaving, withdrawing): realtime may be slow, or, for
 * a DELETE, carry too little to tell which game it was for.
 */
export function refreshMyFlowStatus(gameId: string): void {
  flowReloaders.get(gameId)?.forEach((reload) => reload());
}

// The realtime client hands back the existing channel when a topic is already in use, and adding
// postgres_changes listeners to a channel that has been subscribed throws ("cannot add
// `postgres_changes` callbacks ... after `subscribe()`"), which breaks the whole page. Several
// components on one game page use this hook, and a re-run can start before the previous channel
// has finished closing, so every subscription gets its own topic.
let flowChannelSeq = 0;

/**
 * How long useMyFlowStatus waits before reading again after a failed read, one entry per retry; each delay is spread by
 * up to a fifth either way, so the hooks on one page (one per game card) do not all retry at the same moment. Each
 * failed retry waits for the next entry; after the last there are no more retries until a read sent after the newest
 * failure answers, which starts the count again. Realtime changes, SUBSCRIBED and refreshMyFlowStatus read as always,
 * whatever the count, and so does the tab being shown again; after the session check's failure, so does auth reporting
 * the session working, once per run of failures (see onShown and sessionWorking in useMyFlowStatus). A read sent for
 * one of those in place of a waiting retry does not use that retry up. Nothing else reads again: a failure that
 * outlasts the retries stays until one of those comes.
 */
const FLOW_READ_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

/**
 * The read useMyFlowStatus sends after a failed read when the tab is shown again, or when auth reports the session
 * working, waits a random time up to this, so the hooks on one page (one per game card) do not all read at the same
 * moment.
 */
const FLOW_SESSION_READ_SPREAD_MS = 500;

/**
 * Who is signed in: undefined until the stored session has been read, or while it cannot be (`failed`). `epoch` counts
 * the changes of `id`, so an answer read before the viewer last changed (even to the same member, signed out and back
 * in) is never shown after it.
 */
type Viewer = { id: string | null | undefined; failed: boolean; epoch: number };

function nextViewer(prev: Viewer, id: string | null | undefined, failed: boolean): Viewer {
  if (prev.id === id && prev.failed === failed) return prev;
  return { id, failed, epoch: prev.id === id ? prev.epoch : prev.epoch + 1 };
}

/**
 * The newest answer for one game and viewer (`key`, with the viewer's epoch), and whether a read sent after it has
 * failed.
 */
type FlowRead = {
  key: string;
  /**
   * `onRoster`: the same answer's roster read found the viewer's game_participants row. `approved`: their request is
   * approved.
   */
  answer: {
    status: PlayerFlowStatus;
    settings: GamePaymentSettings | null;
    onRoster: boolean;
    approved: boolean;
  } | null;
  failed: boolean;
};

/**
 * Live-derived join → payment flow status for the signed-in viewer.
 * Refetches whenever a relevant realtime event fires on join_requests,
 * payment_submissions, or game_participants for this (game, user).
 *
 * What the filtered channel actually delivers, per table: INSERTs and UPDATEs
 * on all three (they carry the new row, which the filter is tested against).
 * DELETEs only on game_participants, which has REPLICA IDENTITY FULL, so
 * Realtime can test the user_id filter against the old row; it hands the
 * DELETE over as `{ id }` only (row-level security), hence the id fallback in
 * flowChangeConcernsGame. join_requests and payment_submissions keep the
 * default replica identity: their DELETE's old row has no player_id, so the
 * player_id filter never matches and those DELETEs never arrive (seen on the
 * local stack for game_participants and join_requests; payment_submissions has
 * the same replica identity). A request withdrawn, or a submission deleted, on
 * another device or by the host therefore does not update an open page until
 * something else makes it re-read (a game_participants change, the page's own
 * refreshMyFlowStatus after this device's leave or withdrawal, or a remount).
 *
 * Only a read whose four parts all answered, under the viewer's session, changes `status` and `settings`. Until the
 * first one for this game and viewer, `status` is "none", `settings` null and `loading` true, from the first render
 * with that game and viewer; after it, a failed read leaves the last answer shown. `readFailed` is true while a read
 * sent after the answer now shown (before any answer: any read) has failed and no read sent after that failed one has
 * answered, and while the session cannot be read. A failed read is tried again on its own, after each delay in
 * FLOW_READ_RETRY_DELAYS_MS in turn. After the last, the failure and the last answer stay until a realtime change,
 * SUBSCRIBED, refreshMyFlowStatus, the tab being shown again or (after the session check's failure, once per run of
 * failures) auth reporting the session working sends a read.
 *
 * `onRoster` is whether the answer that set `status` found the viewer's game_participants row: the same read, so the
 * two never disagree, and a failed read keeps both. It is null exactly when there is no answer for this game and
 * viewer (then `status` is "none"): a failed roster read is never taken as "not on the roster". `meta` is
 * flowMeta(status, onRoster): a verified payment says "You're In!" only for a player on the roster. Wording only:
 * nothing else follows it.
 *
 * `approved` is whether the same answer found their join request approved; null as `onRoster` is.
 */
export function useMyFlowStatus(gameId: string | undefined): {
  status: PlayerFlowStatus;
  loading: boolean;
  meta: FlowStepMeta;
  settings: GamePaymentSettings | null;
  readFailed: boolean;
  onRoster: boolean | null;
  approved: boolean | null;
} {
  const [viewer, setViewer] = useState<Viewer>({ id: undefined, failed: false, epoch: 0 });
  const [read, setRead] = useState<FlowRead | null>(null);
  const userId = viewer.id;
  const epoch = viewer.epoch;
  // Set by the read effect while it runs: told when auth reports a working session (see there).
  const onSessionWorking = useRef<((userId: string) => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    // An auth event is at least as new as the session read below, so once one has been heard that read is dropped.
    let heard = false;
    const fromSessionRead = (id: string | null | undefined, failed: boolean) => {
      if (!cancelled && !heard) setViewer((prev) => nextViewer(prev, id, failed));
    };
    // A session that cannot be read (an expired token whose refresh failed) says nothing about who is signed in: the
    // viewer stays unknown until auth reports the session working (TOKEN_REFRESHED, SIGNED_IN) or ended (SIGNED_OUT).
    // Reading it again sooner would not help: auth-js answers a failed refresh from its cache for up to a minute, and
    // what ends that sooner (a refresh here or in another tab, a sign-in, a sign-out) comes here as one of those
    // events.
    supabase.auth.getSession().then(
      ({ data, error }) =>
        error
          ? fromSessionRead(undefined, true)
          : fromSessionRead(data?.session?.user?.id ?? null, false),
      () => fromSessionRead(undefined, true),
    );
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      // INITIAL_SESSION repeats the read above, and auth-js reports a session it failed to load there as none, which
      // would read as signed out.
      if (cancelled || event === "INITIAL_SESSION") return;
      heard = true;
      const id = session?.user?.id ?? null;
      setViewer((prev) => nextViewer(prev, id, false));
      if (id !== null && (event === "TOKEN_REFRESHED" || event === "SIGNED_IN")) {
        onSessionWorking.current?.(id);
      }
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, []);

  const readable = !!gameId && isGameId(gameId);
  const key = readable && typeof userId === "string" ? `${gameId}\n${userId}\n${epoch}` : null;

  useEffect(() => {
    if (!gameId || !isGameId(gameId) || typeof userId !== "string") return;
    const readKey = `${gameId}\n${userId}\n${epoch}`;
    let cancelled = false;
    const knownRowIds = new Set<string>();
    // Reads, numbered as they are sent. Several can be out at once (the read on mount, the one on SUBSCRIBED, one per
    // change, a retry) and they can answer in any order. The rule:
    // - An answer is shown only when its read was sent after the read whose answer is shown now (loadNo >
    //   newestApplied), so an answer never replaces a newer one.
    // - A failure shows nothing and does not move newestApplied: it carried no answer. So a read sent before it that
    //   answers later is still shown, if nothing sent after that read has been shown; it is newer than what is up.
    //   It may predate whatever prompted the failed read, though, so readFailed stays true and the retry stays due
    //   until a read sent after the newest failed one answers (newestFailed > newestApplied). newestFailed only
    //   grows, so an older failure arriving late cannot hide a newer one.
    // - A failure of a read sent before the answer now shown changes nothing and is not retried: that answer is newer.
    let loadsSent = 0;
    let newestApplied = 0;
    let newestFailed = 0;
    const failureOutstanding = () => newestFailed > newestApplied;
    // Whether the read numbered newestFailed failed its session check, and whether a read has been sent because auth
    // reported the session working since the last answer that left no failure behind it (see sessionWorking).
    let newestFailedOnSession = false;
    let sessionReadSent = false;
    // Retries since the last answer that left no failure behind it, and the one retry waiting, if any.
    let retriesSent = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // Whether the timer waiting is one of those retries (counted in retriesSent), not a read sent by readSoon.
    let retryCounted = false;
    const stopRetrying = () => {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
    };
    const retryAfter = (ms: number, counted: boolean) => {
      retryCounted = counted;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void reload();
      }, ms);
    };
    const reload = async () => {
      const loadNo = ++loadsSent;
      let inputs: FlowInputs;
      try {
        inputs = await fetchFlowInputs(gameId, userId);
      } catch (error) {
        if (cancelled || loadNo < newestApplied) return;
        // Once per run of failures: a read that keeps failing (a broken policy, say) leaves the last answer in place,
        // or nothing before any answer, until a read answers, and this says why.
        if (!failureOutstanding()) {
          console.warn(
            `[flow-status] reading the status for ${gameId} failed; keeping the last answer`,
            error,
          );
        }
        if (loadNo > newestFailed) {
          newestFailed = loadNo;
          newestFailedOnSession = error instanceof SessionCheckError;
        }
        setRead((prev) =>
          prev?.key !== readKey
            ? { key: readKey, answer: null, failed: true }
            : prev.failed
              ? prev
              : { ...prev, failed: true },
        );
        const delay = FLOW_READ_RETRY_DELAYS_MS[retriesSent];
        if (retryTimer === null && delay !== undefined) {
          retryAfter(delay * (0.8 + 0.4 * Math.random()), true);
          retriesSent += 1;
        }
        return;
      }
      if (cancelled || loadNo < newestApplied) return;
      newestApplied = loadNo;
      // Keep ids seen earlier too: a DELETE arrives after the row is gone.
      inputs.rowIds.forEach((id) => knownRowIds.add(id));
      setRead({
        key: readKey,
        answer: {
          status: computePlayerFlowStatus(inputs),
          settings: inputs.settings,
          onRoster: inputs.isJoined,
          approved: inputs.joinRequest?.status === "approved",
        },
        failed: failureOutstanding(),
      });
      if (!failureOutstanding()) {
        retriesSent = 0;
        sessionReadSent = false;
        stopRetrying();
      }
    };
    void reload();
    const reloadNow = () => void reload();
    const reloaders = flowReloaders.get(gameId) ?? new Set<() => void>();
    reloaders.add(reloadNow);
    flowReloaders.set(gameId, reloaders);
    const onChange = (p: { eventType?: string; new?: unknown; old?: unknown }) => {
      if (flowChangeConcernsGame(p, gameId, knownRowIds)) void reload();
    };
    // Sends the read that is due now, in place of any retry waiting, after a random wait up to
    // FLOW_SESSION_READ_SPREAD_MS, so the hooks on one page do not all read at once. A retry it replaces was never
    // sent, so it is given back: if this read fails too, that retry still comes.
    const readSoon = () => {
      if (retryTimer !== null && retryCounted) retriesSent -= 1;
      stopRetrying();
      retryAfter(Math.random() * FLOW_SESSION_READ_SPREAD_MS, false);
    };
    // Auth reporting the session working (TOKEN_REFRESHED, SIGNED_IN) sends a read when the newest failure was the
    // session check's: such a read fails again on every retry while auth-js answers the failed refresh from its cache
    // (up to a minute, longer than the retries last). None after any other failure, and one per run of failures, not
    // one per failed read, because the reads can set TOKEN_REFRESHED off themselves: auth-js refreshes inside
    // getSession() when the token looks close to expiry by this device's clock, which with a clock far enough ahead is
    // every time, and a listener elsewhere that throws on that TOKEN_REFRESHED makes the lookup that set it off reject,
    // failing its session check. Each failed read, this hook's or another's, in this tab or another (auth-js passes the
    // event on to the other tabs), would then send the next.
    const sessionWorking = (id: string) => {
      if (
        cancelled ||
        id !== userId ||
        !failureOutstanding() ||
        !newestFailedOnSession ||
        sessionReadSent
      ) {
        return;
      }
      sessionReadSent = true;
      readSoon();
    };
    onSessionWorking.current = sessionWorking;
    // The tab being shown again sends a read after any failure, so coming back to a page whose retries are spent reads
    // again. This goes by the page's own visibility, not by auth's report of it: when the tab is shown again auth-js
    // sends SIGNED_IN only if the token does not need refreshing then; otherwise it refreshes the token and sends
    // TOKEN_REFRESHED, which says nothing about a failure other than the session check's. The reads never set this off.
    const onShown = () => {
      if (document.visibilityState === "visible" && failureOutstanding()) readSoon();
    };
    document.addEventListener("visibilitychange", onShown);

    // Every table here is in the supabase_realtime publication, so the join can wait for the change stream.
    const chan = liveChannel(`flow-status:${gameId}:${userId}:${++flowChannelSeq}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "join_requests",
          filter: `player_id=eq.${userId}`,
        },
        onChange,
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "payment_submissions",
          filter: `player_id=eq.${userId}`,
        },
        onChange,
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "game_participants",
          filter: `user_id=eq.${userId}`,
        },
        onChange,
      )
      // Read again on every SUBSCRIBED: the read on mount may have been answered before changes were live, and
      // changes made while the channel was down are not replayed.
      .subscribe(onLive(reloadNow));

    return () => {
      cancelled = true;
      stopRetrying();
      if (onSessionWorking.current === sessionWorking) onSessionWorking.current = null;
      document.removeEventListener("visibilitychange", onShown);
      reloaders.delete(reloadNow);
      if (reloaders.size === 0) flowReloaders.delete(gameId);
      try {
        supabase.removeChannel(chan);
      } catch {
        /* ignore */
      }
    };
  }, [gameId, userId, epoch]);

  // Derived here rather than reset in the effect, so the first render with a new game or viewer (or the same member
  // signed in again) already shows nothing read for the previous one. No game to read, or nobody signed in, is an
  // answer: nothing is loading.
  const current = key !== null && read?.key === key ? read : null;
  const status = current?.answer?.status ?? "none";
  const onRoster = current?.answer ? current.answer.onRoster : null;
  const settled = !readable || userId === null;
  return {
    status,
    loading: settled ? false : !current?.answer,
    meta: flowMeta(status, onRoster),
    settings: current?.answer?.settings ?? null,
    readFailed: settled ? false : userId === undefined ? viewer.failed : !!current?.failed,
    onRoster,
    approved: current?.answer ? current.answer.approved : null,
  };
}

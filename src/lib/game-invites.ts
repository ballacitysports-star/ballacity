/**
 * WP 2.0: game invitations the server stands behind (migration 20261119100000).
 *
 * The host invites through game_invite_player / game_invite_players; the database checks that they host an open game with
 * room, that the player can be reached (one neutral refusal otherwise), and writes the notification from the real game.
 * The invitee answers through game_respond_invite: accepting approves their place request at once and, on a free game with
 * no guardian approval outstanding, puts them on the roster in the same step (20261127120000); otherwise the payment and
 * guardian steps follow as for any approved player. Nothing here decides who may invite whom.
 */
import { supabase } from "@/integrations/supabase/client";
import {
  DEFAULT_GAME_REMINDER_OFFSETS,
  remindersAhead,
  saveMyGameReminderOffsets,
} from "@/lib/game-reminders";
import { gameTakesPlayersUntil } from "@/lib/game-time";
import { fetchHasGuardianLinkInForce } from "@/lib/guardian-link-in-force";
import { joinWait } from "@/lib/join-guardian-status";
import { USER_ERROR_MESSAGES, errorCode, knownErrorMessage } from "@/lib/user-error";

export type GameInviteStatus = "pending" | "accepted" | "declined" | "cancelled" | "expired";

export type GameInviteGame = {
  id: string;
  title: string;
  sport: string;
  date: string;
  duration?: string;
  ends_at?: string | null;
  all_day?: boolean | null;
  status?: string | null;
  location: string | null;
  timezone: string | null;
  host_id: string;
};

export type GameInvite = {
  id: string;
  game_id: string;
  host_id: string;
  invitee_id: string;
  availability_id: string | null;
  message: string | null;
  status: GameInviteStatus;
  join_request_id: string | null;
  created_at: string;
  responded_at: string | null;
};

export type GameInviteWithGame = GameInvite & { game: GameInviteGame | null };

export type RespondResult = {
  status: GameInviteStatus | "full";
  join_request_id?: string | null;
  /** Whether the player has a roster row in the game now: accepting a free game's invitation writes it (20261127120000). */
  on_roster?: boolean;
};

export type BulkInviteResult = { invited: number; skipped: Record<string, number> };

type Rpc = (
  fn: string,
  args: Record<string, unknown>,
) => PromiseLike<{ data: unknown; error: { message?: string; code?: string } | null }>;
const rpc = () => supabase.rpc.bind(supabase) as unknown as Rpc;

type InvitesTable = {
  select: (cols: string) => {
    eq: (
      col: string,
      v: unknown,
    ) => {
      order: (
        col: string,
        o: { ascending: boolean },
      ) => PromiseLike<{ data: unknown[] | null; error: unknown }>;
    };
  };
};
const invitesTable = () => supabase.from("game_invites" as never) as unknown as InvitesTable;

const GAME_COLUMNS =
  "game:hosted_games(id,title,sport,date,duration,ends_at,all_day,status,location,timezone,host_id)";

/** The sentence a host or player sees for a refusal; the raw code otherwise never reaches the screen. */
export function gameInviteErrorMessage(e: unknown): string {
  // A messaging rule is one more reason a player can't be invited; it reads as the same neutral refusal.
  if (errorCode(e) === "MINOR_MESSAGING_BLOCKED") return USER_ERROR_MESSAGES.INVITE_NOT_AVAILABLE;
  return knownErrorMessage(e) ?? "Something went wrong. Please try again.";
}

/**
 * One database function call; a refusal is thrown as an Error carrying its message only. With `retryDeadlock`, a
 * deadlock (40P01) is tried once more first: Postgres ended the whole call and kept nothing of it, so repeating it is
 * safe. A second deadlock is thrown like any other error.
 */
async function call<T>(
  fn: string,
  args: Record<string, unknown>,
  opts: { retryDeadlock?: boolean } = {},
): Promise<T> {
  let { data, error } = await rpc()(fn, args);
  if (opts.retryDeadlock && error?.code === "40P01") ({ data, error } = await rpc()(fn, args));
  if (error) throw new Error(error.message ?? fn);
  return data as T;
}

/** The host invites one player. A second call while one is pending returns the same invitation. */
export function inviteToGame(
  gameId: string,
  inviteeId: string,
  opts: { availabilityId?: string | null; message?: string | null } = {},
): Promise<string> {
  return call<string>("game_invite_player", {
    _game: gameId,
    _invitee: inviteeId,
    _availability: opts.availabilityId ?? null,
    _message: opts.message?.trim() ? opts.message.trim().slice(0, 500) : null,
  });
}

/** The host invites up to 30 players; reports how many were invited and why the rest were not. */
export function invitePlayersToGame(
  gameId: string,
  inviteeIds: string[],
  message?: string | null,
): Promise<BulkInviteResult> {
  return call<BulkInviteResult>("game_invite_players", {
    _game: gameId,
    _invitees: inviteeIds,
    _message: message?.trim() ? message.trim().slice(0, 500) : null,
  });
}

/**
 * The invitee answers. game_respond_invite runs as one transaction and takes the invitation, the game and the request in
 * that order. A host's decline of the player's request, a guardian's cancel for the same child, or the payment-hold
 * sweep (which locks every expired request in the game up front) at that moment can deadlock with it, and Postgres then
 * ends one of them whole. An ended answer is tried once more (as hostRemoveParticipant does), and the second try reads
 * whatever the other side did (after a host's decline the invitation answers 'cancelled' or 'expired').
 *
 * An accept that leaves the player off the roster may be held for their guardian (a guarded minor: 980 section 5,
 * 20261130110000). The guardian is then told as for a request waiting for them: the server works out whether the place
 * really waits for them and whether they were already told (guardian-push.server, invite_accept). Asked once, after the
 * final answer, and never awaited: it cannot turn the accept into an error.
 */
export async function respondToGameInvite(
  inviteId: string,
  accept: boolean,
): Promise<RespondResult> {
  const res = await call<RespondResult>(
    "game_respond_invite",
    { _invite: inviteId, _accept: accept },
    { retryDeadlock: true },
  );
  if (accept && res?.status === "accepted" && res.on_roster !== true) {
    void import("@/lib/guardian-push.functions")
      .then((m) => m.pingGuardians("invite_accept", inviteId))
      .catch(() => {});
  }
  return res;
}

/**
 * Whether an accepted answer leaves the place waiting for the player's guardian, by the game page's own rule (joinWait:
 * a guardian link in force and a request with no guardian approval), so the toast and the page say the same. A paid
 * game's accept is off the roster for everyone until the payment; only a guarded player's waits for the guardian.
 * Never throws: when it cannot tell, it answers false and the usual words are shown.
 */
export async function acceptWaitsForGuardian(
  res: RespondResult,
  userId: string | null | undefined,
): Promise<boolean> {
  if (res.status !== "accepted" || res.on_roster === true || !res.join_request_id || !userId) {
    return false;
  }
  try {
    const [hasGuardian, req] = await Promise.all([
      fetchHasGuardianLinkInForce(userId),
      supabase
        .from("join_requests")
        .select("status, guardian_approved_at")
        .eq("id", res.join_request_id)
        .maybeSingle(),
    ]);
    const row = req.data as {
      status: "pending" | "approved" | "rejected";
      guardian_approved_at: string | null;
    } | null;
    if (req.error || !row) return false;
    return !!joinWait({
      hostStatus: row.status,
      needsGuardian: hasGuardian,
      guardianApproved: !!row.guardian_approved_at,
    })?.onParent;
  } catch {
    return false;
  }
}

/** The game's start as stored, or null when it could not be read. */
async function readGameStart(gameId: string): Promise<string | null> {
  try {
    const { data } = await supabase
      .from("hosted_games")
      .select("date")
      .eq("id", gameId)
      .maybeSingle();
    return data?.date ?? null;
  } catch {
    return null;
  }
}

/**
 * WP 5.4: once game_respond_invite answers `accepted`, the player gets the default reminder lead times of the game page
 * (DEFAULT_GAME_REMINDER_OFFSETS) that are still ahead, unless they already chose some for this game, "no reminders"
 * included. A start that could not be read keeps them all: one early alert is better than none at all. Best-effort: it
 * never throws, so a failed save cannot turn the accept into an error.
 */
export async function saveDefaultRemindersOnAccept(gameId: string): Promise<void> {
  try {
    const date = await readGameStart(gameId);
    const offsets = date
      ? remindersAhead({ date }, DEFAULT_GAME_REMINDER_OFFSETS)
      : [...DEFAULT_GAME_REMINDER_OFFSETS];
    if (offsets.length === 0) return;
    await saveMyGameReminderOffsets(gameId, offsets, { keepExisting: true });
  } catch {
    // best-effort
  }
}

export function cancelGameInvite(inviteId: string): Promise<string> {
  return call<string>("game_cancel_invite", { _invite: inviteId });
}

/** game_invites is not in the generated types; a filter chain that resolves to the matching ids. */
type PendingInvitesQuery = { eq: (col: string, v: unknown) => PendingInvitesQuery } & PromiseLike<{
  data: { id: string }[] | null;
  error: unknown;
}>;

/**
 * The host ends a player's invitation to one game that is still waiting for an answer, through game_cancel_invite, once
 * the host has removed the player or declined their request: an invitation the host has taken back should not stay open
 * to accept. Best-effort, like the rest of that cleanup: it never throws, and the host's action has already happened.
 */
export async function cancelPendingGameInvitesFor(gameId: string, playerId: string): Promise<void> {
  try {
    const { data, error } = await (
      supabase.from("game_invites" as never) as unknown as {
        select: (cols: string) => PendingInvitesQuery;
      }
    )
      .select("id")
      .eq("game_id", gameId)
      .eq("invitee_id", playerId)
      .eq("status", "pending");
    if (error) return;
    for (const row of data ?? []) {
      await cancelGameInvite(row.id).catch(() => undefined);
    }
  } catch {
    // best-effort
  }
}

function normalize(rows: unknown[] | null): GameInviteWithGame[] {
  return ((rows ?? []) as (GameInvite & { game: GameInviteGame | GameInviteGame[] | null })[]).map(
    (r) => ({ ...r, game: Array.isArray(r.game) ? (r.game[0] ?? null) : r.game }),
  );
}

/** Invitations to the signed-in player still waiting for an answer, for games that still take players. */
export async function listMyPendingGameInvites(
  userId: string,
  now: Date = new Date(),
): Promise<GameInviteWithGame[]> {
  const { data, error } = await invitesTable()
    .select(
      `id,game_id,host_id,invitee_id,availability_id,message,status,join_request_id,created_at,responded_at,${GAME_COLUMNS}`,
    )
    .eq("invitee_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return pendingFor(normalize(data), now);
}

/** Until when (ms) an invitation to this game can be answered; 0 once its host started it. */
function answerableUntil(g: GameInviteGame): number {
  if (g.status === "in_progress") return 0;
  return gameTakesPlayersUntil({
    date: g.date,
    duration: g.duration ?? "",
    endsAt: g.ends_at,
    allDay: g.all_day,
    timezone: g.timezone,
  });
}

/**
 * Pending invitations whose game still takes players (an invitation to a game that started, or to an all-day one that is
 * over, has ended, whatever its status says).
 */
export function pendingFor(
  rows: GameInviteWithGame[],
  now: Date = new Date(),
): GameInviteWithGame[] {
  return rows.filter(
    (r) => r.status === "pending" && !!r.game && answerableUntil(r.game) > now.getTime(),
  );
}

/** Every invitation the host sent for one game, newest first. */
export async function listGameInvitesForGame(gameId: string): Promise<GameInvite[]> {
  const { data, error } = await invitesTable()
    .select(
      "id,game_id,host_id,invitee_id,availability_id,message,status,join_request_id,created_at,responded_at",
    )
    .eq("game_id", gameId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as GameInvite[];
}

type InviteLookupTable = {
  select: (cols: string) => {
    eq: (
      col: string,
      v: unknown,
    ) => {
      eq: (
        col: string,
        v: unknown,
      ) => {
        order: (
          col: string,
          o: { ascending: boolean },
        ) => {
          limit: (n: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>;
        };
      };
    };
  };
};

/** The host's latest invitation of one player to one game, or null. */
export async function findGameInvite(
  gameId: string,
  inviteeId: string,
): Promise<GameInvite | null> {
  const t = supabase.from("game_invites" as never) as unknown as InviteLookupTable;
  const { data, error } = await t
    .select(
      "id,game_id,host_id,invitee_id,availability_id,message,status,join_request_id,created_at,responded_at",
    )
    .eq("game_id", gameId)
    .eq("invitee_id", inviteeId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return ((data ?? [])[0] as GameInvite | undefined) ?? null;
}

type InviteByIdTable = {
  select: (cols: string) => {
    eq: (
      col: string,
      v: unknown,
    ) => { maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }> };
  };
};

/** One invitation by id, as the signed-in user may read it (invitee, host or the invitee's guardian), or null. */
export async function getGameInvite(inviteId: string): Promise<GameInvite | null> {
  const t = supabase.from("game_invites" as never) as unknown as InviteByIdTable;
  const { data, error } = await t
    .select(
      "id,game_id,host_id,invitee_id,availability_id,message,status,join_request_id,created_at,responded_at",
    )
    .eq("id", inviteId)
    .maybeSingle();
  if (error) throw error;
  return (data as GameInvite | null) ?? null;
}

type ProfilesTable = {
  select: (cols: string) => {
    in: (
      col: string,
      ids: readonly string[],
    ) => PromiseLike<{
      data: { id: string; display_name: string | null }[] | null;
      error: unknown;
    }>;
  };
};

/** One read of the profiles the viewer may see: the rows that came back, a blank name as "Player", and the error. */
async function readProfileNames(
  unique: readonly string[],
): Promise<{ names: Record<string, string>; error: unknown }> {
  const t = supabase.from("profiles" as never) as unknown as ProfilesTable;
  const { data, error } = await t.select("id, display_name").in("id", unique);
  const names: Record<string, string> = {};
  for (const p of data ?? []) names[p.id] = p.display_name?.trim() || "Player";
  return { names, error };
}

/** Display names for invited players, as the host may read them; an unreadable profile reads "Player". */
export async function inviteeNames(ids: readonly string[]): Promise<Record<string, string>> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return {};
  // A failed read answers every id as "Player", as an unreadable profile does.
  const { names } = await readProfileNames(unique);
  const out: Record<string, string> = {};
  for (const id of unique) out[id] = "Player";
  return Object.assign(out, names);
}

/**
 * Display names for the profiles the viewer may read, by id. An id whose profile did not come back (a block either
 * way, a suspension or a private profile hides the row) is missing, so a caller can tell it from a player whose name
 * is "Player"; a readable profile with no name reads "Player". A failed read throws rather than answering every id as
 * unreadable, so a caller that leaves out the unreadable ones fails closed. inviteeNames keeps its own answer.
 */
export async function readableProfileNames(
  ids: readonly string[],
): Promise<Record<string, string>> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return {};
  const { names, error } = await readProfileNames(unique);
  if (error) throw error;
  return names;
}

/** A player the host removed from one game and has not let back (public.game_removals, 20261202100000). */
export type GameRemoval = { user_id: string; removed_at: string };

type RemovalsTable = {
  select: (cols: string) => {
    eq: (
      col: string,
      v: unknown,
    ) => {
      order: (
        col: string,
        o: { ascending: boolean },
      ) => PromiseLike<{ data: unknown[] | null; error: unknown }>;
    };
  };
};

/**
 * The game's removal records, newest first, for the host's "Removed from this game" list: an adult among them may be
 * invited back with no post (game_invite_player accepts the record). The table's policy "Hosts see removals from their
 * games" lets the host read them; it also shows a player their own and a guardian their child's, so only the host's
 * panel asks. Best effort: a failed read or a missing table answers none, and the list stays hidden.
 */
export async function listGameRemovals(gameId: string): Promise<GameRemoval[]> {
  if (!gameId) return [];
  try {
    const t = supabase.from("game_removals" as never) as unknown as RemovalsTable;
    const { data, error } = await t
      .select("user_id, removed_at")
      .eq("game_id", gameId)
      .order("removed_at", { ascending: false });
    if (error) return [];
    return (data ?? []) as GameRemoval[];
  } catch {
    return [];
  }
}

/** WP 3.2a: one of the host's regulars, as my_regular_players returns them (migration 20261123100000). */
export type RegularPlayer = {
  user_id: string;
  last_played: string;
  games: number;
  status: "in_game" | "accepted" | "invited" | "declined_recently" | "available";
};

/**
 * The adults who played in this host's games in the last 90 days and may be invited again without an availability post (not
 * blocked, not suspended, not opted out), most recent first, at most 50. Only the game's host can ask.
 */
export async function listRegularPlayers(gameId: string): Promise<RegularPlayer[]> {
  const { data, error } = await supabase.rpc(
    "my_regular_players" as never,
    { _game: gameId } as never,
  );
  if (error) throw error;
  return (data ?? []) as RegularPlayer[];
}

import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  gameInviteErrorMessage,
  inviteToGame,
  listGameRemovals,
  readableProfileNames,
  type GameInvite,
} from "@/lib/game-invites";
import { gameRemovalsKey } from "@/lib/game-removals-query";
import { CANDIDATE_LABEL, candidateState } from "@/lib/host-invites";
import { fetchBlockedUsers } from "@/lib/moderation";

/** "Nov 28, 6:00 PM": when the host removed the player, which also tells apart rows with the same name. */
function removedWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(+d)
    ? ""
    : d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

/**
 * The host's way to invite back a player they removed from this game. A removed adult with no open post and no past
 * game is offered nowhere else, and since the third ask is refused an invitation is their only way back; the server
 * accepts the removal record for an adult (game_invite_player, owner decision of 2026-11-29). The list is the game's
 * removal records except the host, players back on the roster, players the host has blocked (the server refuses an
 * invitation either way across a block, and a block hides the name) and players whose profile the host cannot read
 * (readableProfileNames leaves them out: a block the player made, a suspension or a private profile). Listed as
 * "Player" with the removal time, such a row would tell the host the profile became hidden from him, and it cannot be
 * identified anyway; a block either way and a suspension are refused by the server, and a private player can still ask
 * to join. When the names cannot be read, a first read lists no row and a failed refresh keeps the last list. A
 * pending invitation shows as invited and a decline in the last 7 days as declined this week, both with no button,
 * whatever older accepted invitations the player has; the others have an Invite button that sends one invitation with
 * no post. A minor or the player's invitation setting is refused by the server, and the refusal reads as the
 * catalog's sentence.
 *
 * The buttons wait for what decides them: until the game's invitations have been read (invites is null while they
 * load or after a failed read) and the host's blocks have been read, the rows show with no button.
 *
 * The server also refuses an invitation-only removal: an invitation to the game created at or before the removal, none
 * accepted, and no join request for the game. This section has the invitations and the removal time but not the join
 * requests, and a player who asked and also had an earlier invitation looks the same without them, so it does not hide
 * that row. Telling them apart would need a new query for the game's requests; until then that Invite is refused with
 * the neutral INVITE_NOT_AVAILABLE sentence.
 *
 * Shown inside GameInvitesPanel, which the game page renders for the host only: the read policy also lets a player see
 * their own record and a guardian their child's, so the host gate is the page's, and the host is the viewer whose
 * blocks are read. Nothing shows when there are none.
 */
export function RemovedPlayersSection({
  gameId,
  hostId,
  rosterIds,
  invites,
  onInvited,
}: {
  gameId: string;
  hostId: string | null;
  rosterIds: readonly string[];
  /** The game's invitations, or null while they load or after a failed read (then no row has a button). */
  invites: readonly GameInvite[] | null;
  onInvited: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  // The roster is in the key so a roster change starts a new read and a player let back drops out. Removing a player
  // who is not on the roster (approved, awaiting payment) leaves the roster as it was, so RosterPlayerRow's Remove and
  // Remove and block, the bin's removal and the answers to a join request refresh the ["game-removals", gameId] prefix
  // themselves (invalidateGameRemovals); with that, a change made on this page shows here at once. The host's blocks
  // are read here too, so the same refresh after a block drops the row.
  const removals = useQuery({
    queryKey: gameRemovalsKey(gameId, rosterIds),
    queryFn: async () => {
      const rows = await listGameRemovals(gameId);
      if (rows.length === 0) return { rows, names: {}, blocked: null };
      const [names, blocked] = await Promise.all([
        // Only the profiles the host can read. A failed read fails the query: no row on a first read, the last
        // list on a refresh (react-query keeps it).
        readableProfileNames(rows.map((r) => r.user_id)),
        // Blocks are known or not: null when they could not be read, and then no row gets a button.
        hostId
          ? fetchBlockedUsers(hostId).then(
              (list) => new Set(list.map((b) => b.id)),
              () => null,
            )
          : Promise.resolve(null),
      ]);
      return { rows, names, blocked };
    },
    staleTime: 15_000,
    // A roster change starts a new key: keep the last list on screen until it answers, so nothing jumps.
    placeholderData: keepPreviousData,
  });

  // An accepted invitation is the place they were removed from (removal leaves it accepted), not a way in now. Left in,
  // candidateState would answer "joined" before it looks at a later decline, and the row would offer an Invite the
  // server refuses for 7 days (INVITE_DECLINED_RECENTLY). Without them a pending invitation still reads as invited and
  // a decline in the last 7 days as declined this week.
  const unaccepted = useMemo(
    () => (invites ? invites.filter((i) => i.status !== "accepted") : null),
    [invites],
  );

  const people = useMemo(() => {
    const blocked = removals.data?.blocked ?? null;
    const rows = (removals.data?.rows ?? [])
      .filter((r) => r.user_id !== hostId && !rosterIds.includes(r.user_id))
      .filter((r) => !blocked?.has(r.user_id))
      .flatMap((r) => {
        const name = removals.data?.names[r.user_id];
        // A profile the host cannot read is left out (see above).
        if (name === undefined) return [];
        const st = unaccepted
          ? candidateState(r.user_id, { hostId, rosterIds, invites: unaccepted })
          : null;
        return [
          {
            id: r.user_id,
            name,
            when: removedWhen(r.removed_at),
            state: st === "host" || st === "joined" ? null : st,
            // No button until the invitations and the blocks are known.
            canInvite: unaccepted !== null && blocked !== null,
          },
        ];
      });
    // Two players may share a display name: those rows say when.
    const seen = new Map<string, number>();
    for (const p of rows) seen.set(p.name, (seen.get(p.name) ?? 0) + 1);
    return rows.map((p) => ({
      ...p,
      label:
        (seen.get(p.name) ?? 0) > 1 && p.when
          ? `Invite ${p.name} back, removed ${p.when}`
          : `Invite ${p.name} back`,
    }));
  }, [removals.data, hostId, rosterIds, unaccepted]);

  if (people.length === 0) return null;

  const invite = async (id: string, name: string) => {
    setBusy(id);
    try {
      await inviteToGame(gameId, id);
      toast.success(`Invited ${name} back.`);
      onInvited();
    } catch (e) {
      toast.error(gameInviteErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-4" data-testid="removed-players-section">
      <h3 id="removed-from-game" className="text-xs font-bold uppercase text-muted-foreground">
        Removed from this game
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Players you removed. You can invite an adult back; they choose whether to come.
      </p>
      <ul className="mt-2 space-y-2" aria-labelledby="removed-from-game">
        {people.map((p) => (
          <li
            key={p.id}
            className="flex min-h-11 items-center justify-between gap-3 rounded-2xl border border-border px-3 py-2 text-sm"
          >
            <span className="min-w-0">
              <span className="block truncate font-semibold">{p.name}</span>
              {p.when && (
                <span className="block truncate text-xs text-muted-foreground">
                  Removed {p.when}
                </span>
              )}
            </span>
            {p.state ? (
              <span className="shrink-0 text-[11px] font-bold uppercase text-muted-foreground">
                {CANDIDATE_LABEL[p.state]}
              </span>
            ) : p.canInvite ? (
              <Button
                size="sm"
                variant="outline"
                className="h-11 shrink-0 rounded-full px-3 text-xs"
                disabled={busy === p.id}
                aria-label={p.label}
                onClick={() => void invite(p.id, p.name)}
              >
                <Send className="mr-1 h-3.5 w-3.5" aria-hidden /> Invite
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

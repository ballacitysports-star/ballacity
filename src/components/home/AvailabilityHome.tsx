import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarCheck,
  CalendarDays,
  ChevronRight,
  Loader2,
  Mail,
  Plus,
  Search,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { userErrorMessage } from "@/lib/user-error";
import { useAuth } from "@/hooks/use-auth";
import { useParentMode } from "@/hooks/use-parent-mode";
import { supabase } from "@/integrations/supabase/client";
import {
  listMyAvailabilities,
  listMyContactRequests,
  reconfirmAvailability,
} from "@/lib/availability";
import {
  availabilityGateMessage,
  useAvailabilityGate,
  useQuickPostFlow,
} from "@/lib/availability-gate";
import { listMyPendingGameInvites } from "@/lib/game-invites";
import {
  HOME_AVAILABILITY_SETTING_KEY,
  parseHomeAvailabilitySetting,
  sportsLabel,
  summarizeHomeAvailability,
  type HomePost,
} from "@/lib/home-availability";
import { QuickAvailabilitySheet } from "@/components/availability/QuickAvailabilitySheet";
import { MY_GAMES_HASH } from "@/lib/my-games-link";
import { AvailabilityRequiredNotice } from "@/components/availability/AvailabilityRequiredNotice";
import { SeenAsNotice } from "@/components/profile/SeenAsNotice";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Reads the switch. A failed read keeps the new Home (see parseHomeAvailabilitySetting). */
export async function fetchHomeAvailabilitySwitch(): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", HOME_AVAILABILITY_SETTING_KEY)
      .maybeSingle();
    if (error) return true;
    return parseHomeAvailabilitySetting((data as { value?: unknown } | null)?.value);
  } catch {
    return true;
  }
}

/**
 * WP 1.6: the top of Home for a signed-in player is the "I'm available" card (AvailabilityHome), then, under what is
 * waiting for them ("Needs you now"), four shortcuts (HomeShortcuts). Both are hidden in parent mode (a guardian acting
 * for a child uses the family screens) and when a Super admin turns the `home_availability_first` switch off. The rest
 * of Home is the same either way.
 *
 * WP 4.1: while the switch loads, placeholders of the same height hold the space so Home doesn't jump.
 */
function useHomeAvailability() {
  const { user } = useAuth();
  const { isParentMode, isGuardianAccount } = useParentMode();
  const enabled = useQuery({
    queryKey: ["home-availability-switch"],
    queryFn: fetchHomeAvailabilitySwitch,
    staleTime: 5 * 60_000,
  });
  const hidden = !user || isParentMode || (!enabled.isLoading && enabled.data !== true);
  return { userId: user?.id ?? "", hidden, loading: enabled.isLoading, isGuardianAccount };
}

/**
 * A large "I'm available" card or, once the member is listed, where their availability stands, with "Still available" in
 * one tap when it is about to run out. "I'm available" and "Add a time" open the quick sheet; a member who can't post
 * yet gets a dialog saying why, with the next step ("Complete my profile" comes back to posting).
 */
export function AvailabilityHome({ className = "" }: { className?: string }) {
  const { userId, hidden, loading } = useHomeAvailability();
  if (hidden) return null;
  if (loading) {
    return (
      <div className={className} aria-hidden data-testid="home-availability-skeleton">
        <div className="h-[112px] animate-pulse rounded-3xl border border-border bg-surface" />
      </div>
    );
  }
  return <Section userId={userId} className={className} />;
}

/**
 * Four shortcuts: Find players, Find games, My games and Invitations (pending invitations and contact requests to them,
 * counted).
 *
 * "Find games" is Home's own games list (/discover only redirects back to Home): `onFindGames` shows everyone's games
 * and Home scrolls to the list. "My games" is a link to the member's "Upcoming" list on Me (`/profile#my-games`): the
 * games they host, joined, asked to join or wait on. It never filters Home, so Home keeps showing games to join.
 * "Invitations" and the card's "My availability" open one screen, /availability.
 */
export function HomeShortcuts({
  className = "",
  onFindGames,
}: {
  className?: string;
  onFindGames: () => void;
}) {
  const { userId, hidden, loading, isGuardianAccount } = useHomeAvailability();
  // A guardian's account acting as a team, trainer or gym still sees these, but its Profile tab is the Parent Center,
  // which has no Upcoming list: "My games" would drop it there with nothing to show.
  const showMyGames = !isGuardianAccount;
  const invitations = useQuery({
    queryKey: ["home-pending-invitations", userId],
    // Pending contact requests plus game invitations waiting for an answer (WP 2.0).
    queryFn: async () => {
      const [requests, invites] = await Promise.all([
        listMyContactRequests("inbox"),
        listMyPendingGameInvites(userId).catch(() => []),
      ]);
      return requests.filter((r) => r.status === "pending").length + invites.length;
    },
    staleTime: 60_000,
    enabled: !hidden && !loading,
  });
  if (hidden) return null;
  const columns = showMyGames ? "grid-cols-4" : "grid-cols-3";
  if (loading) {
    return (
      <div
        className={`grid gap-2 ${columns} ${className}`}
        aria-hidden
        data-testid="home-shortcuts-skeleton"
      >
        {Array.from({ length: showMyGames ? 4 : 3 }, (_, i) => (
          <div
            key={i}
            className="h-[76px] animate-pulse rounded-2xl border border-border bg-surface"
          />
        ))}
      </div>
    );
  }
  return (
    <nav aria-label="Shortcuts" className={`grid gap-2 ${columns} ${className}`}>
      <Shortcut to="/players" icon={Users} label="Find players" />
      <button
        type="button"
        onClick={onFindGames}
        className="relative flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-border bg-surface px-1 text-center"
      >
        <Search className="h-5 w-5 text-lime" aria-hidden />
        <span className="text-[11px] font-semibold leading-tight">Find games</span>
      </button>
      {showMyGames && (
        <Shortcut to="/profile" hash={MY_GAMES_HASH} icon={CalendarDays} label="My games" />
      )}
      <Shortcut to="/availability" icon={Mail} label="Invitations" count={invitations.data ?? 0} />
    </nav>
  );
}

function Section({ userId, className }: { userId: string; className: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const gate = useAvailabilityGate();
  // A tap on "I'm available" or "Add a time", as Find players answers it too. The sheet opens for anyone who may
  // post, and for a member who only lacks a sport with a level: it asks for that itself. The dialog says why posting
  // isn't possible yet, with the next step (never a silent redirect); it is left for what the sheet cannot fix (the
  // wrong profile, or no name). A tap that comes before the check has answered waits for it.
  const {
    start: post,
    waiting,
    sheetOpen: quickOpen,
    setSheetOpen: setQuickOpen,
    refusalOpen: gateOpen,
    setRefusalOpen: setGateOpen,
  } = useQuickPostFlow(gate);
  // The sheet is mounted at its first opening and kept from then on. It knows of a post that is still on its way
  // only while it stays mounted: taken away at each closing, it could be opened again to send the same post twice.
  // Not before the first opening: most visits to Home never post, and the sheet reads the profile when it mounts.
  const [sheetMounted, setSheetMounted] = useState(false);
  if (quickOpen && !sheetMounted) setSheetMounted(true);
  const [busy, setBusy] = useState(false);

  // Same query key as the posting gate, so both read one cached list.
  const mine = useQuery({
    queryKey: ["my-availabilities", userId],
    queryFn: () => listMyAvailabilities(),
    staleTime: 30_000,
  });
  const summary = summarizeHomeAvailability((mine.data ?? []) as unknown as HomePost[]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["my-availabilities", userId] });

  const stillAvailable = async (p: HomePost) => {
    setBusy(true);
    try {
      await reconfirmAvailability(p.id, p.status as never);
      toast.success("Thanks, you're listed for 2 more weeks");
      await refresh();
    } catch (e) {
      toast.error(userErrorMessage(e, "Couldn't update your availability. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Your availability" className={className}>
      {mine.isLoading ? (
        <div
          className="h-[112px] animate-pulse rounded-3xl border border-border bg-surface"
          aria-hidden
        />
      ) : summary.kind === "none" ? (
        <button
          type="button"
          onClick={post}
          aria-busy={waiting || undefined}
          className="flex w-full items-center gap-4 rounded-3xl bg-lime-gradient p-5 text-left text-primary-foreground glow-lime"
        >
          <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-black/15">
            {/* A tap that waits for the posting check shows it: the plus turns. */}
            {waiting ? (
              <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <Plus className="h-6 w-6" strokeWidth={2.5} aria-hidden />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xl font-extrabold leading-tight">I'm available</span>
            <span className="block text-sm opacity-90">
              Tell players near you when you can play. Takes three taps.
            </span>
          </span>
          <ChevronRight className="h-5 w-5 shrink-0" aria-hidden />
        </button>
      ) : (
        <div
          className={`rounded-3xl border p-4 ${
            summary.kind === "attention"
              ? "border-coral/40 bg-coral/10"
              : "border-lime/30 bg-surface"
          }`}
        >
          <div className="flex items-start gap-3">
            <CalendarCheck
              className={`mt-0.5 h-6 w-6 shrink-0 ${summary.kind === "attention" ? "text-coral" : "text-lime"}`}
              aria-hidden
            />
            <div className="min-w-0 flex-1">
              <p className="text-base font-bold">
                {summary.kind === "attention" ? "Still available to play?" : "You're available"}
              </p>
              <p className="truncate text-sm text-muted-foreground">
                {sportsLabel(summary.post.sports)} · {summary.listing.label}
                {summary.count > 1 ? ` · and ${summary.count - 1} more` : ""}
              </p>
              {/* Only for a post others can really see: how they see the member who posted it. */}
              {summary.listing.state === "listed" && <SeenAsNotice context="posted" name={null} />}
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {summary.kind === "attention" && summary.listing.canReconfirm && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void stillAvailable(summary.post)}
                className="min-h-11 rounded-full bg-lime-gradient px-4 text-sm font-bold text-primary-foreground disabled:opacity-60"
              >
                Still available
              </button>
            )}
            <Link
              to="/availability"
              className="inline-flex min-h-11 items-center rounded-full border border-border px-4 text-sm font-semibold"
            >
              My availability
            </Link>
            <button
              type="button"
              onClick={post}
              aria-busy={waiting || undefined}
              className="inline-flex min-h-11 items-center gap-1 rounded-full border border-border px-4 text-sm font-semibold"
            >
              {waiting ? (
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Plus className="h-4 w-4" aria-hidden />
              )}{" "}
              Add a time
            </button>
          </div>
        </div>
      )}

      {/* The same wait in words, for a screen reader: a turning icon says nothing there. */}
      <p role="status" className="sr-only">
        {waiting ? "Checking whether you can post…" : ""}
      </p>

      {sheetMounted && (
        <QuickAvailabilitySheet
          open={quickOpen}
          onOpenChange={setQuickOpen}
          onPosted={(stillOpen) => {
            // A post that stalled can end after its sheet was closed and opened again: that opening stays.
            if (stillOpen) setQuickOpen(false);
            void refresh();
            toast.success("You're listed. Players near you can see when you're free.");
          }}
          onMoreOptions={() => {
            setQuickOpen(false);
            // The full form (several days, a note, a travel radius) on My availability & invitations.
            void navigate({ to: "/availability", search: { compose: "more" } });
          }}
        />
      )}

      <Dialog open={gateOpen} onOpenChange={setGateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Post your availability</DialogTitle>
            {/* The reason, announced with the title when the dialog opens. */}
            <DialogDescription className="sr-only">
              {availabilityGateMessage(gate.reason, gate.missing)}
            </DialogDescription>
          </DialogHeader>
          {/* After "Switch to my player profile" the check answers for the player profile: a missing name stays in
              this dialog; anything the sheet can deal with closes it (useQuickPostFlow). */}
          <AvailabilityRequiredNotice reason={gate.reason} missing={gate.missing} />
        </DialogContent>
      </Dialog>
    </section>
  );
}

function Shortcut({
  to,
  hash,
  icon: Icon,
  label,
  count = 0,
}: {
  to: string;
  /** The block of the page to open at (`#<hash>`). */
  hash?: string;
  icon: typeof Users;
  label: string;
  count?: number;
}) {
  const named = count > 0 ? `${label}, ${count} waiting` : label;
  return (
    <Link
      to={to as never}
      hash={hash}
      aria-label={named}
      className="relative flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-border bg-surface px-1 text-center"
    >
      <Icon className="h-5 w-5 text-lime" aria-hidden />
      <span className="text-[11px] font-semibold leading-tight">{label}</span>
      {count > 0 && (
        <span
          aria-hidden
          className="absolute right-1.5 top-1.5 grid min-w-5 place-items-center rounded-full bg-coral-strong px-1 text-[10px] font-bold text-white"
        >
          {count > 9 ? "9+" : count}
        </span>
      )}
    </Link>
  );
}

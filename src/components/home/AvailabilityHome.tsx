import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarCheck, CalendarDays, ChevronRight, Mail, Plus, Search, Users } from "lucide-react";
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
  quickPostStep,
  useAvailabilityGate,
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
 * WP 1.6: the top of Home for a signed-in player. A large "I'm available" card (or, once they are listed, where their
 * availability stands, with "Still available" in one tap when it is about to run out), then four shortcuts: Find
 * players, Find games, My games and Invitations (pending invitations and contact requests to them, counted).
 *
 * "Find games" is Home's own games list (/discover only redirects back to Home): `onFindGames` shows everyone's games
 * and Home scrolls to the list. "My games" is a link to the member's "Upcoming" list on Me (`/profile#my-games`):
 * the games they host, joined, asked to join or wait on. It never filters Home, so Home keeps showing games to join.
 *
 * Hidden in parent mode (a guardian acting for a child uses the family screens) and when a Super admin turns the
 * `home_availability_first` switch off. The feed below is unchanged.
 *
 * WP 4.1: while the switch loads, a placeholder of the section's height holds the space so Home doesn't jump. "I'm
 * available" and "Add a time" open the quick sheet; a member who can't post yet gets a dialog saying why, with the
 * next step ("Complete my profile" comes back to posting). "My availability" and "Invitations" open one screen,
 * /availability.
 */
export function AvailabilityHome({
  className = "",
  onFindGames,
}: {
  className?: string;
  onFindGames: () => void;
}) {
  const { user } = useAuth();
  const { isParentMode, isGuardianAccount } = useParentMode();
  const enabled = useQuery({
    queryKey: ["home-availability-switch"],
    queryFn: fetchHomeAvailabilitySwitch,
    staleTime: 5 * 60_000,
  });
  if (!user || isParentMode) return null;
  if (enabled.isLoading) return <HomeAvailabilitySkeleton className={className} />;
  if (enabled.data !== true) return null;
  return (
    <Section
      userId={user.id}
      className={className}
      onFindGames={onFindGames}
      // A guardian's account acting as a team, trainer or gym still sees this section, but its Profile tab is the
      // Parent Center, which has no Upcoming list: "My games" would drop it there with nothing to show.
      showMyGames={!isGuardianAccount}
    />
  );
}

/** The section's height while the switch loads: the card (112px), the gap (12px) and the shortcuts row (76px). */
function HomeAvailabilitySkeleton({ className }: { className: string }) {
  return (
    <div className={className} aria-hidden data-testid="home-availability-skeleton">
      <div className="h-[112px] animate-pulse rounded-3xl border border-border bg-surface" />
      <div className="mt-3 grid grid-cols-4 gap-2">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="h-[76px] animate-pulse rounded-2xl border border-border bg-surface"
          />
        ))}
      </div>
    </div>
  );
}

function Section({
  userId,
  className,
  onFindGames,
  showMyGames,
}: {
  userId: string;
  className: string;
  onFindGames: () => void;
  showMyGames: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const gate = useAvailabilityGate();
  const [quickOpen, setQuickOpen] = useState(false);
  // The sheet is mounted at its first opening and kept from then on. It knows of a post that is still on its way
  // only while it stays mounted: taken away at each closing, it could be opened again to send the same post twice.
  // Not before the first opening: most visits to Home never post, and the sheet reads the profile when it mounts.
  const [sheetMounted, setSheetMounted] = useState(false);
  if (quickOpen && !sheetMounted) setSheetMounted(true);
  // Why posting isn't possible yet, in a dialog with the next step (never a silent redirect).
  const [gateOpen, setGateOpen] = useState(false);
  // A tap that came while the posting check was still loading; answered as soon as it settles.
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);

  // Same query key as the posting gate, so both read one cached list.
  const mine = useQuery({
    queryKey: ["my-availabilities", userId],
    queryFn: () => listMyAvailabilities(),
    staleTime: 30_000,
  });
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
  });

  const summary = summarizeHomeAvailability((mine.data ?? []) as unknown as HomePost[]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["my-availabilities", userId] });

  // The sheet opens for anyone who may post, and for a member who only lacks a sport with a level: it asks for that
  // itself. The dialog is left for what the sheet cannot fix (the wrong profile, or no name), and waits for all it
  // rests on. The same decision as Find players makes (quickPostStep).
  const postStep = quickPostStep(gate);
  const post = () => {
    if (postStep === "wait") setWaiting(true);
    else if (postStep === "sheet") setQuickOpen(true);
    else setGateOpen(true);
  };
  useEffect(() => {
    if (!waiting || postStep === "wait") return;
    setWaiting(false);
    if (postStep === "sheet") setQuickOpen(true);
    else setGateOpen(true);
  }, [waiting, postStep]);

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

  const pending = invitations.data ?? 0;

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
            <Plus className="h-6 w-6" strokeWidth={2.5} aria-hidden />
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
              <Plus className="h-4 w-4" aria-hidden /> Add a time
            </button>
          </div>
        </div>
      )}

      <nav
        aria-label="Shortcuts"
        className={`mt-3 grid gap-2 ${showMyGames ? "grid-cols-4" : "grid-cols-3"}`}
      >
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
        <Shortcut to="/availability" icon={Mail} label="Invitations" count={pending} />
      </nav>

      {sheetMounted && (
        <QuickAvailabilitySheet
          open={quickOpen}
          onOpenChange={setQuickOpen}
          onPosted={() => {
            setQuickOpen(false);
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
          <AvailabilityRequiredNotice
            reason={gate.reason}
            missing={gate.missing}
            onSwitched={() => {
              // Ask the posting check again for the player profile: a missing name belongs in this dialog, a missing
              // sport and level in the sheet, which asks for them.
              setGateOpen(false);
              setWaiting(true);
            }}
          />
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

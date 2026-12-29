import { useEffect, useState } from "react";
import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";
import { Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { withRequireAuth } from "@/components/RequireAuth";
import { BackHeader } from "@/components/layout/BackHeader";
import { ErrorState } from "@/components/ui/error-state";
import { pageHead } from "@/lib/seo";
import { useAuth } from "@/hooks/use-auth";
import { useParentMode } from "@/hooks/use-parent-mode";
import { useAvailabilityGate } from "@/lib/availability-gate";
import type { PlayerAvailability } from "@/lib/availability";
import { MineView } from "@/components/players/MineView";
import { QuickAvailabilitySheet } from "@/components/availability/QuickAvailabilitySheet";
import { PostAvailabilityDialog } from "@/components/availability/PostAvailabilityDialog";
import { AvailabilityRequiredNotice } from "@/components/availability/AvailabilityRequiredNotice";
import { AVAILABILITY_POST_RETURN } from "@/lib/profile-return";

const availabilitySearchSchema = z.object({
  // Open posting once on arrival, if the posting check passes: "quick" is the quick sheet (AVAILABILITY_POST_RETURN,
  // after "Complete my profile"), "more" the full form (Home's "More options").
  compose: fallback(z.enum(["", "quick", "more"]), "").default(""),
});

export const Route = createFileRoute("/availability")({
  head: () =>
    pageHead({
      path: "/availability",
      title: "My availability & invitations — BallaCity",
      description:
        "Post when you're free to play, pause or renew your posts, and answer game invitations and requests.",
      noindex: true,
    }),
  validateSearch: zodValidator(availabilitySearchSchema),
  ssr: false,
  component: withRequireAuth(AvailabilityPage),
});

/**
 * WP 4.1: one screen for "My availability & invitations". Your posts (pause, resume, renew, remove), game invitations,
 * and the requests to and from you, with "I'm available" on top. It replaces the old "Mine" tab of Find Players
 * (`/players?tab=mine` now redirects here). Hidden in parent mode: a guardian acting for a child uses the family
 * screens, and a child's availability rules are enforced on the server either way.
 */
function AvailabilityPage() {
  const { user } = useAuth();
  const {
    isParentMode,
    loading: parentLoading,
    isError: parentUnknown,
    refetch: askParentModeAgain,
  } = useParentMode();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/availability" });
  const qc = useQueryClient();
  const gate = useAvailabilityGate();
  const [quickOpen, setQuickOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PlayerAvailability | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  // Set by a tap on "Switch to my player profile". The switch shows in the app at once, before it is saved, and the
  // posting check then answers for the player profile: the sheet opens if it may, and a player profile that still
  // has no name gets "Complete my profile" instead of a sheet that can't post. It answers that one tap: it is
  // taken back as the switch shows, a moment after the tap, so nothing opens later by itself, whatever the save
  // of the switch does.
  const [recheckGate, setRecheckGate] = useState(false);
  // The full form is on screen: for a new post, or for one being edited.
  const formShowing = formOpen || !!editing;

  // Arriving to post (back from "Complete my profile", or Home's "More options"): open it once if the check allows.
  // The flag is cleared either way, so a member who still can't post sees the explanation below and never loops.
  // The full form saves only for a profile that may post, so "more" opens it only then. The sheet also opens for a
  // member who lacks nothing but a sport and level: it asks for them itself.
  // Never in parent mode, and not before we know whether it is parent mode: the page redirects to /feed then, and
  // clearing the flag here would race that redirect. Nor when parent mode is not known (parentUnknown).
  // A "no" that rests on this browser's copy of the profile alone is not acted on (gate.profilePending): in a
  // browser the member never saved their profile in, the copy lacks a level the stored profile holds, and "More
  // options" would open the sheet they have just left instead of the full form.
  useEffect(() => {
    if (!search.compose || gate.checking || parentLoading || parentUnknown || isParentMode) return;
    const which = search.compose;
    const allowed = which === "more" ? gate.canPost : gate.canStartQuickPost;
    if (!allowed && gate.profilePending) return;
    void navigate({ search: { compose: "" }, replace: true });
    if (which === "more" && gate.canPost) setFormOpen(true);
    else if (gate.canStartQuickPost) setQuickOpen(true);
  }, [
    search.compose,
    gate.checking,
    gate.canPost,
    gate.canStartQuickPost,
    gate.profilePending,
    parentLoading,
    parentUnknown,
    isParentMode,
    navigate,
  ]);

  useEffect(() => {
    // Still the other profile: the switch has not shown yet. That takes a moment, not the seconds the save takes.
    if (!recheckGate || gate.checking || gate.reason === "wrong_profile") return;
    setRecheckGate(false);
    // Not over the full form, should the member have opened one of their posts in that moment.
    if (gate.canStartQuickPost && !formShowing) setQuickOpen(true);
  }, [recheckGate, gate.checking, gate.reason, gate.canStartQuickPost, formShowing]);

  // Arrived to post, and the answer the page acts on has not come: the first effect above is waiting for the same
  // things. Shown and said. After "More options" the page would otherwise look finished, as if that tap had done
  // nothing, until the form opens by itself.
  const composeAllowed = search.compose === "more" ? gate.canPost : gate.canStartQuickPost;
  const composeWaits =
    !!search.compose &&
    !parentLoading &&
    !parentUnknown &&
    !isParentMode &&
    (gate.checking || (!composeAllowed && gate.profilePending));
  // The line that says so is on the page first, empty, and gets its words a moment later. A screen reader reads
  // out a change to a line it already knows, and may say nothing of one that arrives with its words in place.
  const [waitSaid, setWaitSaid] = useState(false);
  useEffect(() => setWaitSaid(composeWaits), [composeWaits]);
  const sayingWait = composeWaits && waitSaid;

  // Parent mode is decided by a separate guardian check; nothing here (posting included) shows until it settles.
  if (parentLoading) {
    return (
      <div className="min-h-dvh bg-background pb-24">
        <BackHeader title="My availability & invitations" fallbackTo="/feed" />
        <main className="page-shell-narrow py-4" aria-busy="true">
          <p className="sr-only">Loading…</p>
          <div className="h-12 animate-pulse rounded-2xl bg-surface" aria-hidden />
        </main>
      </div>
    );
  }
  // The guardian check failed, or it said yes and the active profile is not known: whether this is Parent Mode is not
  // known, so neither this page (a parent would see the athlete's page) nor the redirect (a player would be sent away).
  // Try again asks again.
  if (parentUnknown) {
    return (
      <div className="min-h-dvh bg-background pb-24">
        <BackHeader title="My availability & invitations" fallbackTo="/feed" />
        <main className="page-shell-narrow py-4">
          <ErrorState
            title="Couldn't load this page."
            description="It's usually temporary — try again in a moment."
            onRetry={askParentModeAgain}
          />
        </main>
      </div>
    );
  }
  if (isParentMode) return <Navigate to="/feed" replace />;

  const reload = () => {
    setReloadTick((t) => t + 1);
    // Home's availability card reads the same list.
    void qc.invalidateQueries({ queryKey: ["my-availabilities", user?.id] });
  };

  return (
    <div className="min-h-dvh bg-background pb-24">
      <BackHeader title="My availability & invitations" fallbackTo="/feed" />

      <main className="page-shell-narrow space-y-4 py-4">
        <h1 className="sr-only">My availability &amp; invitations</h1>
        <p className="text-sm text-muted-foreground">
          Post when you're free to play. Hosts near you can invite you to their games.
        </p>

        {/* While the page waits before opening what the member came for (see composeWaits). */}
        <p
          role="status"
          className={
            sayingWait ? "flex items-center gap-2 text-sm text-muted-foreground" : "sr-only"
          }
        >
          {sayingWait && (
            <>
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
                aria-hidden
              />
              {search.compose === "more"
                ? "Opening the full form…"
                : "Checking whether you can post…"}
            </>
          )}
        </p>

        {/* Only for what the sheet cannot fix (signed out, another profile, no name). A missing sport and level is
            asked for in the sheet, so that member gets the button. Not on the word of this browser's copy of the
            profile alone: the stored profile is waited for. The list of the member's posts is not: no answer
            rests on it. */}
        {!gate.checking && !gate.canStartQuickPost && !gate.profilePending && (
          <AvailabilityRequiredNotice
            reason={gate.reason}
            missing={gate.missing}
            returnTo={AVAILABILITY_POST_RETURN}
            onSwitching={() => setRecheckGate(true)}
          />
        )}
        {gate.canStartQuickPost && (
          <button
            type="button"
            onClick={() => {
              setQuickOpen(true);
              // Arrived to open the full form, which is still waiting for the profile: this tap is the answer to
              // that. Left in place, the form would open over the sheet when the profile answers.
              if (search.compose) void navigate({ search: { compose: "" }, replace: true });
            }}
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-lime-gradient text-base font-bold text-primary-foreground glow-lime"
          >
            <Plus className="h-5 w-5" strokeWidth={2.5} aria-hidden /> I'm available
          </button>
        )}

        <MineView
          user={user ? { id: user.id } : null}
          onEdit={(m) => setEditing(m)}
          refreshKey={reloadTick}
        />
      </main>

      <QuickAvailabilitySheet
        open={quickOpen}
        onOpenChange={setQuickOpen}
        onPosted={(stillOpen) => {
          // A post that stalled can end after its sheet was closed and opened again: that opening stays.
          if (stillOpen) setQuickOpen(false);
          reload();
          toast.success("You're listed. Players near you can see when you're free.");
        }}
        onMoreOptions={() => {
          setQuickOpen(false);
          setFormOpen(true);
        }}
      />

      {formShowing && (
        <PostAvailabilityDialog
          initial={editing}
          onClose={() => {
            setFormOpen(false);
            setEditing(null);
          }}
          onPosted={() => {
            const wasEdit = !!editing;
            setFormOpen(false);
            setEditing(null);
            reload();
            toast.success(wasEdit ? "Availability updated" : "Availability posted");
          }}
        />
      )}
    </div>
  );
}

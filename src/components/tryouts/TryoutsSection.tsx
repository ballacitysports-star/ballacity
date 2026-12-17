import { useState } from "react";
import { VENUE_HIDDEN_LABEL } from "@/lib/post-venues";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { CalendarClock, MapPin, Megaphone, Users } from "lucide-react";
import { toast } from "sonner";
import { blockedMessage, heldNotice } from "@/lib/post-moderation";
import { DraftWithAi } from "@/components/DraftWithAi";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { ErrorState } from "@/components/ui/error-state";
import { userErrorMessage } from "@/lib/user-error";
import { isAuthRefusal } from "@/lib/error-report";
import { cancelThrown } from "@/lib/tryout-cancel-outcome";
import {
  listUpcomingTryouts,
  getTryoutRsvpContext,
  rsvpTryout,
  cancelTryoutRsvp,
  listMyTryoutRegistrations,
  listMyManagedTeams,
  type TryoutListing,
} from "@/lib/tryouts.functions";
import { createTeamPost } from "@/lib/team-posts.functions";
import { RefundPolicyFields } from "@/components/RefundPolicyFields";
import {
  DEFAULT_REFUND_RULE,
  normalizeRefundPolicy,
  refundDisclaimer,
  type RefundPolicy,
} from "@/lib/refund-policy";
import {
  CANCEL_CUTOFF_PRESETS,
  DEFAULT_CANCEL_CUTOFF_MIN,
  cancelPolicyNote,
  isLateCancel,
  lateCancelWarning,
} from "@/lib/cancel-window";
import { pluralize } from "@/lib/pluralize";

const KIND_LABEL = { tryout: "Tryout", clinic: "Camp / Clinic" } as const;
/** Events the landing's compact list shows before "See all". */
const COMPACT_LIMIT = 3;

function fmtDate(d: string | null) {
  if (!d) return "Date TBA";
  return new Date(d).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Upcoming tryouts and camps with RSVP. `compact` is the landing page's version: a sub-block of the combined
 * "Tryouts, teams, trainers & facilities" section, so its heading is one level down and it lists a few events only.
 */
export function TryoutsSection({ compact = false }: { compact?: boolean } = {}) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const list = useServerFn(listUpcomingTryouts);
  const upcoming = useQuery({
    queryKey: ["tryouts", "upcoming"],
    queryFn: () => list(),
  });
  const data = upcoming.data ?? [];
  const [active, setActive] = useState<TryoutListing | null>(null);
  const [posting, setPosting] = useState(false);
  // The landing's compact list shows a few events; "See all" opens the rest in place (there is no tryouts index page).
  const [showAll, setShowAll] = useState(false);
  const mine = useMyTryoutRegistrations();

  const requireAuth = (fn: () => void) =>
    user ? fn() : navigate({ to: "/auth", search: { next: "/#tryouts" } });

  const Heading = compact ? "h3" : "h2";
  const ItemHeading = compact ? "h4" : "h3";
  const shown = compact && !showAll ? data.slice(0, COMPACT_LIMIT) : data;
  const hiddenCount = data.length - shown.length;

  return (
    <section
      id="tryouts"
      className={compact ? "mt-10 scroll-mt-20" : "page-shell py-16"}
      aria-labelledby="tryouts-heading"
    >
      <div
        className={
          compact
            ? "mb-4 flex flex-wrap items-end justify-between gap-3"
            : "mb-8 flex flex-wrap items-end justify-between gap-4"
        }
      >
        <div>
          <Heading
            id="tryouts-heading"
            className={
              compact
                ? "font-display text-xl font-semibold"
                : "font-display text-3xl md:text-4xl font-bold"
            }
          >
            {compact ? "Upcoming tryouts & camps" : "Open tryouts & camps"}
          </Heading>
          <p
            className={
              compact
                ? "mt-1 max-w-xl text-sm text-muted-foreground"
                : "mt-2 max-w-xl text-muted-foreground"
            }
          >
            Teams and coaches post tryouts and camps. Players and parents RSVP and sign the team
            waiver in one step.
          </p>
        </div>
        <Button
          onClick={() => requireAuth(() => setPosting(true))}
          className={compact ? "min-h-11 rounded-full" : "rounded-full"}
        >
          <Megaphone className="mr-1 h-4 w-4" /> Post a tryout
        </Button>
      </div>

      {mine.failed && data.length > 0 && (
        // Without an answer the RSVP buttons below cannot say who is already registered.
        <ErrorState
          className="mb-4 rounded-2xl px-4 py-4"
          title="Couldn't load your tryout registrations."
          description="It's usually temporary — try again in a moment."
          onRetry={mine.retry}
        />
      )}
      {!upcoming.data ? (
        // A failed read is not "No upcoming tryouts yet."; a failed refresh keeps the list on screen.
        upcoming.isError ? (
          <ErrorState
            className="rounded-2xl px-4 py-5"
            title="Couldn't load tryouts and camps."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void upcoming.refetch()}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Loading events…</p>
        )
      ) : data.length === 0 ? (
        <div
          className={
            compact
              ? "rounded-2xl border border-border bg-card p-5 text-center"
              : "rounded-2xl border border-border bg-card p-8 text-center"
          }
        >
          <p className="font-semibold">No upcoming tryouts yet.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Run a team? Be the first to post one.
          </p>
        </div>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((t) => {
            const left = t.spotsMax != null ? Math.max(t.spotsMax - t.spotsTaken, 0) : null;
            return (
              <li key={t.id} className="flex flex-col rounded-2xl border border-border bg-card p-5">
                <div className="flex items-center justify-between text-xs">
                  <span className="rounded-full bg-lime/15 px-2 py-0.5 font-semibold text-lime">
                    {KIND_LABEL[t.kind]}
                  </span>
                  <span className="text-muted-foreground">{t.price ? `$${t.price}` : "Free"}</span>
                </div>
                <ItemHeading className="mt-3 font-display text-lg font-semibold">
                  <Link to="/tryouts/$postId" params={{ postId: t.id }} className="hover:underline">
                    {t.title}
                  </Link>
                </ItemHeading>
                <Link
                  to="/teams/$teamId"
                  params={{ teamId: t.teamId }}
                  className="text-sm text-muted-foreground hover:underline"
                >
                  {t.teamName}
                </Link>
                <div className="mt-3 space-y-1 text-sm text-muted-foreground">
                  <p className="flex items-center gap-2">
                    <CalendarClock className="h-4 w-4" />
                    {fmtDate(t.eventDate)}
                  </p>
                  {t.location ? (
                    <p className="flex items-center gap-2">
                      <MapPin className="h-4 w-4" />
                      {t.location}
                    </p>
                  ) : t.venueHidden ? (
                    <p className="flex items-center gap-2">
                      <MapPin className="h-4 w-4" />
                      {VENUE_HIDDEN_LABEL}
                    </p>
                  ) : null}
                  {left != null && (
                    <p className="flex items-center gap-2">
                      <Users className="h-4 w-4" />
                      {left === 0 ? "Full" : `${pluralize(left, "spot")} left`}
                    </p>
                  )}
                </div>
                {mine.ids.has(t.id) ? (
                  <Button
                    className="mt-4 rounded-full"
                    variant="outline"
                    onClick={() => requireAuth(() => setActive(t))}
                  >
                    Registered ✓ · Manage
                  </Button>
                ) : (
                  <Button
                    className="mt-4 rounded-full"
                    variant="secondary"
                    // Until the registrations answer, a full event still opens the dialog, where a member can manage theirs.
                    disabled={left === 0 && !mine.unknown}
                    onClick={() => requireAuth(() => setActive(t))}
                  >
                    {left === 0 ? "Full" : "RSVP"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-4 inline-flex min-h-11 items-center rounded-full border border-border bg-surface px-4 text-sm font-semibold"
        >
          See all {data.length} tryouts &amp; camps
        </button>
      )}

      {active && <RsvpDialog tryout={active} onClose={() => setActive(null)} />}
      {posting && <PostTryoutDialog onClose={() => setPosting(false)} />}
    </section>
  );
}

/**
 * The events the signed-in user (or a linked child) is registered for: their ids (none until answered), whether a
 * signed-in user's registrations are still unknown (no answer yet), and whether the read failed with no answer.
 */
export function useMyTryoutRegistrations() {
  const { user } = useAuth();
  const fn = useServerFn(listMyTryoutRegistrations);
  const q = useQuery({
    queryKey: ["tryouts", "mine", user?.id ?? null],
    queryFn: () => fn(),
    enabled: !!user,
  });
  return {
    ids: new Set(q.data ?? []),
    unknown: !!user && !q.data,
    failed: !!user && !q.data && q.isError,
    retry: () => void q.refetch(),
  };
}

export function RsvpDialog({ tryout, onClose }: { tryout: TryoutListing; onClose: () => void }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const ctxFn = useServerFn(getTryoutRsvpContext);
  const rsvp = useServerFn(rsvpTryout);
  const cancel = useServerFn(cancelTryoutRsvp);
  const ctxKey = ["tryouts", "ctx", tryout.id];
  const ctxQuery = useQuery({
    queryKey: ctxKey,
    queryFn: () => ctxFn({ data: { postId: tryout.id } }),
  });
  const ctx = ctxQuery.data;
  const [who, setWho] = useState<string>("me");
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [acceptedRefund, setAcceptedRefund] = useState(false);
  const paid = Number(tryout.price ?? 0) > 0;

  const target = who === "me" ? user?.id : who;
  const onBehalf = who === "me" ? null : who;
  const isRegistered = !!target && ctx?.registered.includes(target);
  const needsWaiver = !!ctx?.waiver && !!target && !ctx.signed.includes(target);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ctxKey });
    qc.invalidateQueries({ queryKey: ["tryouts", "upcoming"] });
    qc.invalidateQueries({ queryKey: ["tryouts", "mine"] });
  };

  // A call that fails outright says so and frees the buttons; the dialog then reads the registration again. An auth
  // refusal (signed out, a bad token) comes before anything is written; any other throw may come after the
  // registration was saved, so it never says "not saved", and the re-read shows what is stored.
  const submit = async () => {
    setBusy(true);
    try {
      const r = await rsvp({
        data: {
          postId: tryout.id,
          onBehalfOf: onBehalf,
          waiverId: ctx?.waiver?.id ?? null,
          attested: agree,
        },
      });
      if (!r.ok) return toast.error(r.error);
      toast.success("You're registered!");
      refresh();
    } catch (e) {
      toast.error(
        isAuthRefusal(e)
          ? userErrorMessage(e, "Couldn't save your registration. Please try again.")
          : "Couldn't confirm your registration. Please check and try again.",
      );
      refresh();
    } finally {
      setBusy(false);
    }
  };
  const doCancel = async () => {
    setBusy(true);
    try {
      const r = await cancel({ data: { postId: tryout.id, onBehalfOf: onBehalf } });
      if (!r.ok) return toast.error(r.error);
      toast.success("Registration cancelled");
      setConfirmingCancel(false);
      refresh();
    } catch (e) {
      // As with submit: any throw but an auth refusal may come after the cancellation was saved.
      toast.error(cancelThrown(e, "Couldn't cancel your signup. Please try again.").words);
      // The re-read decides what shows. A confirm left open would come back with the next registration.
      setConfirmingCancel(false);
      refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{tryout.title}</DialogTitle>
          <DialogDescription>
            {tryout.teamName} · {fmtDate(tryout.eventDate)}
          </DialogDescription>
        </DialogHeader>
        {tryout.body && (
          <p className="whitespace-pre-wrap text-sm text-muted-foreground">{tryout.body}</p>
        )}
        {!ctx ? (
          // Not "not registered", no waiver or no children: the form comes only from an answer.
          ctxQuery.isError ? (
            <ErrorState
              className="rounded-lg px-4 py-5"
              title="Couldn't load your registration details."
              description="It's usually temporary — try again in a moment."
              onRetry={() => void ctxQuery.refetch()}
            />
          ) : (
            <p className="text-sm text-muted-foreground">Loading…</p>
          )
        ) : (
          <div className="space-y-4">
            {ctx.children.length > 0 && (
              <div>
                <label className="text-xs font-semibold text-muted-foreground">
                  Who's attending?
                </label>
                <select
                  className="mt-1 w-full rounded-md border border-input bg-background p-2 text-sm"
                  value={who}
                  onChange={(e) => {
                    setWho(e.target.value);
                    setAgree(false);
                    setConfirmingCancel(false);
                  }}
                >
                  <option value="me">Me</option>
                  {ctx.children.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {isRegistered ? (
              <div className="space-y-3">
                <p className="text-sm font-semibold text-lime">Registered ✓</p>
                {confirmingCancel ? (
                  <div className="space-y-3 rounded-lg border border-coral/40 bg-coral/10 p-3">
                    <p className="text-sm">
                      Cancel{" "}
                      {onBehalf
                        ? `${ctx.children.find((c) => c.id === onBehalf)?.name ?? "your child"}'s`
                        : "your"}{" "}
                      spot at {tryout.title}? {tryout.teamName} will be told and the spot opens up
                      for someone else.
                      {tryout.price
                        ? " If you already paid the team, ask them about a refund."
                        : ""}
                    </p>
                    {isLateCancel(tryout.eventDate, tryout.cancelCutoffMin) && (
                      <p role="alert" className="text-xs font-semibold text-amber-500">
                        {lateCancelWarning(tryout.cancelCutoffMin)}
                      </p>
                    )}
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => setConfirmingCancel(false)}
                      >
                        Keep my spot
                      </Button>
                      <Button variant="destructive" disabled={busy} onClick={doCancel}>
                        {busy ? "Cancelling…" : "Yes, cancel"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => setConfirmingCancel(true)}
                  >
                    Cancel registration
                  </Button>
                )}
              </div>
            ) : (
              <>
                {needsWaiver && ctx.waiver && (
                  <div className="rounded-lg border border-border p-3">
                    <p className="text-sm font-semibold">
                      {ctx.waiver.title}{" "}
                      <span className="text-xs text-muted-foreground">v{ctx.waiver.version}</span>
                    </p>
                    <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground">
                      {ctx.waiver.content}
                    </div>
                    <label className="mt-3 flex items-start gap-2 text-sm">
                      <Checkbox checked={agree} onCheckedChange={(v) => setAgree(v === true)} />
                      <span>
                        {onBehalf
                          ? "I am this child's parent or legal guardian and agree to this waiver on their behalf."
                          : "I have read and agree to this waiver."}
                      </span>
                    </label>
                  </div>
                )}
                {needsWaiver && !agree && (
                  <p className="text-xs font-semibold text-coral">
                    Check the waiver box above to continue.
                  </p>
                )}
                {paid && (
                  <label className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                    <Checkbox
                      checked={acceptedRefund}
                      onCheckedChange={(v) => setAcceptedRefund(v === true)}
                      aria-label="I understand the refund terms"
                    />
                    <span>
                      {refundDisclaimer(
                        normalizeRefundPolicy(tryout.refundRule, tryout.lateRefundPct),
                        tryout.cancelCutoffMin,
                      )}
                    </span>
                  </label>
                )}
                <Button
                  className="w-full"
                  disabled={busy || (needsWaiver && !agree) || (paid && !acceptedRefund)}
                  onClick={submit}
                >
                  {needsWaiver ? "Sign waiver & RSVP" : "RSVP"}
                </Button>
                <p className="text-center text-xs text-muted-foreground">
                  {cancelPolicyNote(tryout.cancelCutoffMin)}
                </p>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PostTryoutDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const teamsFn = useServerFn(listMyManagedTeams);
  const create = useServerFn(createTeamPost);
  const { data: teams } = useQuery({ queryKey: ["tryouts", "my-teams"], queryFn: () => teamsFn() });
  const [f, setF] = useState({
    teamId: "",
    kind: "tryout" as "tryout" | "clinic",
    title: "",
    body: "",
    date: "",
    location: "",
    spots: "",
    price: "",
    cancelCutoff: String(DEFAULT_CANCEL_CUTOFF_MIN),
  });
  const [refund, setRefund] = useState<RefundPolicy>({ rule: DEFAULT_REFUND_RULE, latePct: 0 });
  const [busy, setBusy] = useState(false);
  const teamId = f.teamId || teams?.[0]?.id || "";

  const submit = async () => {
    if (!teamId || !f.title.trim() || !f.date)
      return toast.error("Team, title and date are required.");
    setBusy(true);
    try {
      const result = await create({
        data: {
          teamId,
          kind: f.kind,
          title: f.title.trim(),
          body: f.body,
          eventDate: new Date(f.date).toISOString(),
          location: f.location || null,
          spotsMax: f.spots ? Number(f.spots) : null,
          price: f.price ? Number(f.price) : null,
          cancelCutoffMin: Number(f.cancelCutoff) || 0,
          ...(f.price && Number(f.price) > 0
            ? { refundRule: refund.rule, lateRefundPct: refund.latePct }
            : {}),
        },
      });
      const held = heldNotice(result);
      if (held) toast.message(held);
      else toast.success("Posted! Players can now RSVP.");
      qc.invalidateQueries({ queryKey: ["tryouts", "upcoming"] });
      onClose();
    } catch (e) {
      toast.error(blockedMessage(e) ?? "Couldn't post. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Post a tryout or camp</DialogTitle>
          <DialogDescription>
            If your team has a published waiver, attendees sign it when they RSVP.
          </DialogDescription>
        </DialogHeader>
        {!teams ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : teams.length === 0 ? (
          <div className="space-y-3 text-sm">
            <p>You need to own, manage or coach a team to post tryouts.</p>
            <Button asChild>
              <Link to="/teams/create">Create a team</Link>
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <select
              className="w-full rounded-md border border-input bg-background p-2 text-sm"
              value={teamId}
              onChange={(e) => setF({ ...f, teamId: e.target.value })}
            >
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <div className="flex gap-2">
              {(["tryout", "clinic"] as const).map((k) => (
                <Button
                  key={k}
                  type="button"
                  size="sm"
                  variant={f.kind === k ? "default" : "outline"}
                  onClick={() => setF({ ...f, kind: k })}
                >
                  {KIND_LABEL[k]}
                </Button>
              ))}
            </div>
            <Input
              placeholder="Title (e.g. U14 fall tryouts)"
              maxLength={120}
              value={f.title}
              onChange={(e) => setF({ ...f, title: e.target.value })}
            />
            <Input
              type="datetime-local"
              value={f.date}
              onChange={(e) => setF({ ...f, date: e.target.value })}
            />
            <Input
              placeholder="Location"
              value={f.location}
              onChange={(e) => setF({ ...f, location: e.target.value })}
            />
            <div className="flex gap-2">
              <Input
                type="number"
                min={1}
                placeholder="Spots (optional)"
                value={f.spots}
                onChange={(e) => setF({ ...f, spots: e.target.value })}
              />
              <Input
                type="number"
                min={0}
                placeholder="Fee $ (optional)"
                value={f.price}
                onChange={(e) => setF({ ...f, price: e.target.value })}
              />
            </div>
            <label className="block text-xs font-semibold text-muted-foreground">
              Cancellation cutoff
              <select
                className="mt-1 w-full rounded-md border border-input bg-background p-2 text-sm font-normal text-foreground"
                value={f.cancelCutoff}
                onChange={(e) => setF({ ...f, cancelCutoff: e.target.value })}
              >
                {CANCEL_CUTOFF_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span className="mt-1 block font-normal">
                Cancelling after this counts as late and lowers the player's reliability.
              </span>
            </label>
            {f.price && Number(f.price) > 0 && (
              <RefundPolicyFields
                idPrefix="post-refund"
                value={refund}
                onChange={setRefund}
                cutoffMin={Number(f.cancelCutoff) || 0}
              />
            )}
            <Textarea
              placeholder="Details: age groups, what to bring…"
              value={f.body}
              onChange={(e) => setF({ ...f, body: e.target.value })}
            />
            <DraftWithAi
              kind={f.kind}
              title={f.title}
              body={f.body}
              onApply={(d) => setF((cur) => ({ ...cur, title: d.title, body: d.body }))}
            />
            <Button className="w-full" disabled={busy} onClick={submit}>
              Post
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

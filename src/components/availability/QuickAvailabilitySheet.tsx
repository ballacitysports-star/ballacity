import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { SeenAsNotice, SeenAsPointer } from "@/components/profile/SeenAsNotice";
import { TierChips } from "@/components/sports/TierChips";
import { useAuth } from "@/hooks/use-auth";
import { createAvailability } from "@/lib/availability";
import { errorText, userErrorMessage } from "@/lib/user-error";
import {
  AVAILABILITY_INTENTS,
  INTENT_LABEL,
  type AvailabilityIntent,
} from "@/lib/availability-levels";
import { availabilityGateMessage, useAvailabilityGate } from "@/lib/availability-gate";
import { TIME_PRESETS, WEEKDAY_LABELS, fromDateKey, toDateKey } from "@/lib/availability-timeslots";
import {
  mergeKnownSports,
  sameLevel,
  saveSportLevelToProfile,
  useStoredSportLevels,
  type KnownSport,
} from "@/lib/profile-sport-level";
import {
  buildQuickPost,
  levelQuestion,
  quickDateKey,
  quickDefaults,
  quickSportOptions,
  type QuickChoice,
} from "@/lib/quick-availability";
import { SPORTS, type Sport } from "@/lib/sample-data";
import { orderSportsByPriority, readSportContext } from "@/lib/sport-hubs";
import { levelTiers, scaleForSport, toggleSportTier, type SportLevel } from "@/lib/sport-levels";
import { useMyProfile } from "@/lib/user-prefs-store";

/** Every sport there is, the ones newcomers pick most first. */
const ALL_SPORTS = orderSportsByPriority(SPORTS).map((s) => s.name as string);

function Chip({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`min-h-11 rounded-full border px-4 text-sm font-bold transition-colors ${
        selected
          ? "border-lime bg-lime text-primary-foreground"
          : "border-border bg-surface text-muted-foreground"
      }`}
    >
      {children}
    </button>
  );
}

type SheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPosted: () => void;
  onMoreOptions?: () => void;
};

/**
 * "I'm available" in three taps: day, time of day, post. Sport, level and city come from the profile; "More options"
 * opens the full form for several days, a note or a travel radius.
 *
 * A member whose profile has no sport with a level yet is asked for one here, in the same sheet, and it is saved to
 * the profile when they post. The rule has not changed (a post needs a name and one sport with a level); only where
 * the question is asked has. A member who can already post sees no question.
 */
export function QuickAvailabilitySheet({
  open,
  onOpenChange,
  onPosted,
  onMoreOptions,
}: SheetProps) {
  const { user } = useAuth();
  const [saving, setSaving] = useState(false);
  // A new body for every opening and every account, so each opening starts from fresh defaults with nothing picked.
  const [opening, setOpening] = useState({ open, count: 0 });
  if (opening.open !== open) setOpening({ open, count: opening.count + (open ? 1 : 0) });

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        // A save and a post are on their way: closing now would let a second post start beside the first.
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      {/* dvh, not vh: the sheet scrolls inside itself, so it must fit what a phone shows with its address bar up. */}
      <SheetContent side="bottom" className="flex max-h-[92dvh] flex-col gap-0 rounded-t-3xl p-0">
        <QuickAvailabilityBody
          key={`${user?.id ?? ""}:${opening.count}`}
          userId={user?.id ?? null}
          saving={saving}
          setSaving={setSaving}
          onPosted={onPosted}
          onMoreOptions={onMoreOptions}
        />
      </SheetContent>
    </Sheet>
  );
}

function QuickAvailabilityBody({
  userId,
  saving,
  setSaving,
  onPosted,
  onMoreOptions,
}: {
  userId: string | null;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onPosted: () => void;
  onMoreOptions?: () => void;
}) {
  const profile = useMyProfile();
  const gate = useAvailabilityGate();
  const localSports = profile?.sports ?? [];
  const localHasLevel = localSports.some((s) => !!s.level?.tier);
  // Only a member with no level in this browser's copy needs the stored profile looked at: is there really none?
  const stored = useStoredSportLevels(userId, !localHasLevel);

  // Day, time, repeat and intents. The sport and the area follow the profile until the member touches them.
  const [base, setBase] = useState<QuickChoice>(() => quickDefaults(null));
  const [pickedSport, setPickedSport] = useState<string | null>(null);
  const [typedCity, setTypedCity] = useState<string | null>(null);
  // Levels picked in this opening, by sport. A sport listed here with null had its level taken off again.
  const [picks, setPicks] = useState<Record<string, SportLevel | null>>({});
  // Levels this opening has already saved to the profile, so trying again after a failed post never saves twice.
  const [savedLevels, setSavedLevels] = useState<Record<string, SportLevel>>({});
  // How many times Post was refused for want of a level: 0 shows no message, and each refusal says it afresh.
  const [refusals, setRefusals] = useState(0);
  const levelMissing = refusals > 0;
  const [cameFrom] = useState<Sport | null>(() => readSportContext());
  // Raised by "Change" beside the Post button: the notice at the end of the form comes into view.
  const [noticeAttention, setNoticeAttention] = useState(0);
  const levelRef = useRef<HTMLFieldSetElement>(null);
  const ids = useId();

  const merged = mergeKnownSports(localSports, stored.status === "ok" ? stored.sports : null);
  // What this opening saved is known at once: this browser's copy of the profile may not have caught up, or could
  // not be written.
  const known: KnownSport[] = [
    ...merged.map((s) => ({ ...s, level: savedLevels[s.name] ?? s.level })),
    ...Object.entries(savedLevels)
      .filter(([name]) => !merged.some((s) => s.name === name))
      .map(([name, level]) => ({ name, level })),
  ];
  const knownNames = known.map((s) => s.name);
  const anyLevel = known.some((s) => !!s.level?.tier);

  // Decided once per opening, when it is known: does the profile have a level anywhere? It stays decided, and so
  // does the order of the sports, so neither the question nor a chip moves under the member's finger when their own
  // answer is saved.
  const [asking, setAsking] = useState<boolean | null>(null);
  const [askOptions, setAskOptions] = useState<string[]>([]);
  const decided = anyLevel ? false : stored.status === "ok" ? true : null;
  if (asking === null && decided !== null) {
    setAsking(decided);
    if (decided) setAskOptions(quickSportOptions(knownNames, ALL_SPORTS));
  }
  // The stored profile is being looked at and has not answered: neither "ask" nor "ready" would be honest yet.
  const waiting = asking === null && !!userId && !localHasLevel;
  const mode =
    asking === true
      ? "ask"
      : asking === false || !waiting
        ? "ready"
        : stored.status === "failed"
          ? "failed"
          : "loading";

  const sportOptions = mode === "ask" ? askOptions : quickSportOptions(knownNames, null);
  const defaultSport =
    known[0]?.name ?? (mode === "ask" && cameFrom ? cameFrom : sportOptions[0]) ?? "Basketball";
  const sport = pickedSport ?? defaultSport;
  const city = typedCity ?? profile?.city ?? "";
  const choice: QuickChoice = { ...base, sport, city };
  // What the profile holds for this sport, as far as the sheet knows.
  const knownLevel = known.find((s) => s.name === sport)?.level ?? null;
  const level = sport in picks ? picks[sport] : knownLevel;
  const question = levelQuestion(sport);

  const set = (patch: Partial<QuickChoice>) => setBase((c) => ({ ...c, ...patch }));
  const dateKey = quickDateKey(choice.day);
  const weekdayLabel = WEEKDAY_LABELS[fromDateKey(dateKey).getDay()];
  const todayKey = toDateKey(new Date());

  const post = async () => {
    if (saving) return;
    const refusedByGate =
      !gate.loading &&
      !gate.canPost &&
      !(gate.reason === "incomplete_profile" && !gate.missing.name);
    if (refusedByGate) {
      toast.error(availabilityGateMessage(gate.reason, gate.missing));
      return;
    }
    // From here on, the sport and the area are the member's: a profile that arrives late must not swap them.
    setPickedSport(sport);
    setTypedCity(city);
    if (mode === "loading" || mode === "failed") return;
    if (mode === "ask" && !level?.tier) {
      setRefusals((n) => n + 1);
      const target = levelRef.current;
      target?.focus();
      const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      target?.scrollIntoView?.({ block: "nearest", behavior: calm ? "auto" : "smooth" });
      return;
    }
    // Checked before anything is saved: a time that has passed must not leave a level saved and no post.
    const draft = buildQuickPost(choice, { sports: [{ name: sport, level }], city });
    if (!draft.ok) {
      toast.error(draft.error);
      return;
    }
    setSaving(true);
    try {
      let posted = level;
      if (mode === "ask" && level?.tier && !sameLevel(level, knownLevel)) {
        if (!userId) {
          toast.error(availabilityGateMessage("signed_out"));
          return;
        }
        try {
          posted = await saveSportLevelToProfile({
            userId,
            sport,
            level,
            known,
            replaces: savedLevels[sport] ?? null,
          });
        } catch {
          toast.error("Couldn't save your level. Please try again.");
          return;
        }
        const saved = posted;
        setSavedLevels((all) => ({ ...all, [sport]: saved }));
        setPicks((all) => ({ ...all, [sport]: saved }));
      }
      const built = buildQuickPost(choice, { sports: [{ name: sport, level: posted }], city });
      if (!built.ok) {
        toast.error(built.error);
        return;
      }
      await createAvailability(built.payload);
      onPosted();
    } catch (e) {
      // createAvailability's own sign-in sentence still shows; anything else is never raw text (WP 4.0).
      toast.error(
        errorText(e) === "Sign in to post availability."
          ? "Sign in to post availability."
          : userErrorMessage(e, "Couldn't post your availability. Please try again."),
      );
    } finally {
      setSaving(false);
    }
  };

  const toggleIntent = (i: AvailabilityIntent) =>
    set({
      intents: choice.intents.includes(i)
        ? choice.intents.filter((x) => x !== i)
        : [...choice.intents, i],
    });

  const toggleTier = (tier: string) => {
    // Answering the question settles the sport as well.
    setPickedSport(sport);
    setRefusals(0);
    setPicks((all) => ({ ...all, [sport]: toggleSportTier(sport as Sport, level, tier) }));
  };

  const legend = "mb-2 text-xs font-bold uppercase text-muted-foreground";
  const helpId = `${ids}-level-help`;
  const missingId = `${ids}-level-missing`;

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4 pt-6">
        <SheetHeader className="text-left">
          <SheetTitle>I'm available</SheetTitle>
          <SheetDescription>
            Players and hosts near you will see when you can play.
          </SheetDescription>
        </SheetHeader>

        <div className="mt-4 space-y-5">
          {mode === "loading" && (
            <div role="status" aria-busy="true" aria-label="Loading your sports">
              <div className={legend} aria-hidden="true">
                Sport
              </div>
              <div
                className="h-11 w-40 rounded-full border border-border bg-surface motion-safe:animate-pulse"
                aria-hidden="true"
              />
            </div>
          )}

          {mode === "failed" && (
            <div
              role="alert"
              className="rounded-2xl border border-border bg-surface px-4 py-3 text-sm"
            >
              <p className="font-semibold">Couldn't load your sports.</p>
              <p className="mt-0.5 text-muted-foreground">Check your connection and try again.</p>
              <Button
                type="button"
                variant="outline"
                className="mt-3 min-h-11"
                onClick={stored.retry}
              >
                Try again
              </Button>
            </div>
          )}

          {(mode === "ready" || mode === "ask") && sportOptions.length > 0 && (
            <fieldset>
              <legend className={legend}>Sport</legend>
              <div className="flex flex-wrap gap-2">
                {sportOptions.map((s) => (
                  <Chip
                    key={s}
                    selected={sport === s}
                    onClick={() => {
                      setPickedSport(s);
                      setRefusals(0);
                    }}
                  >
                    {s}
                  </Chip>
                ))}
              </div>
            </fieldset>
          )}

          {mode === "ask" && (
            <fieldset
              ref={levelRef}
              tabIndex={-1}
              aria-describedby={levelMissing ? `${missingId} ${helpId}` : helpId}
              className="rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <legend className="mb-1 text-sm font-bold text-foreground">{question.ask}</legend>
              {levelMissing && (
                <p
                  key={refusals}
                  id={missingId}
                  role="alert"
                  className="mb-2 text-sm font-semibold text-destructive"
                >
                  {question.missing}
                </p>
              )}
              <p id={helpId} className="mb-2 text-xs text-muted-foreground">
                {question.help}
              </p>
              <TierChips
                key={sport}
                scale={scaleForSport(sport as Sport)}
                selected={levelTiers(level)}
                onToggle={toggleTier}
                size="touch"
                ariaPrefix={sport}
              />
            </fieldset>
          )}

          <fieldset>
            <legend className={legend}>When</legend>
            <div className="flex flex-wrap gap-2">
              <Chip selected={choice.day === "today"} onClick={() => set({ day: "today" })}>
                Today
              </Chip>
              <Chip selected={choice.day === "tomorrow"} onClick={() => set({ day: "tomorrow" })}>
                Tomorrow
              </Chip>
              <label
                className={`flex min-h-11 items-center gap-2 rounded-full border px-3 text-sm font-bold ${
                  typeof choice.day === "object"
                    ? "border-lime bg-lime/10 text-foreground"
                    : "border-border bg-surface text-muted-foreground"
                }`}
              >
                <span>Pick a day</span>
                <Input
                  type="date"
                  aria-label="Pick a day"
                  min={todayKey}
                  value={typeof choice.day === "object" ? choice.day.date : ""}
                  onChange={(e) => e.target.value && set({ day: { date: e.target.value } })}
                  className="h-8 w-auto border-0 bg-transparent px-1 text-sm"
                />
              </label>
            </div>
          </fieldset>

          <fieldset>
            <legend className={legend}>Time</legend>
            <div className="flex flex-wrap gap-2">
              {TIME_PRESETS.map((p) => (
                <Chip
                  key={p.id}
                  selected={choice.timeId === p.id}
                  onClick={() => set({ timeId: p.id })}
                >
                  {p.label}
                </Chip>
              ))}
            </div>
          </fieldset>

          <label className="flex min-h-11 items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4">
            <span className="text-sm font-semibold">Every {weekdayLabel}</span>
            <Switch
              checked={choice.weekly}
              onCheckedChange={(v) => set({ weekly: v })}
              aria-label={`Repeat every ${weekdayLabel}`}
            />
          </label>
          {choice.weekly && (
            <p className="-mt-3 text-xs text-muted-foreground">
              We'll check in every two weeks so your post stays current.
            </p>
          )}

          <fieldset>
            <legend className={legend}>Up for</legend>
            <div className="flex flex-wrap gap-2">
              {AVAILABILITY_INTENTS.map((i) => (
                <Chip key={i} selected={choice.intents.includes(i)} onClick={() => toggleIntent(i)}>
                  {INTENT_LABEL[i]}
                </Chip>
              ))}
            </div>
          </fieldset>

          <label className="block">
            <span className="mb-2 block text-xs font-bold uppercase text-muted-foreground">
              Area
            </span>
            <Input
              value={city}
              onChange={(e) => setTypedCity(e.target.value)}
              placeholder="City, e.g. Buford"
              maxLength={120}
            />
            {!city.trim() && (
              <span className="mt-1 block text-xs text-muted-foreground">
                Add your area so players nearby can find you.
              </span>
            )}
          </label>

          {/* How others will see this post: a hidden member is "Player" to them, and can choose here. */}
          <SeenAsNotice context="post" name={profile?.name ?? null} attention={noticeAttention} />
        </div>
      </div>

      {/* Outside the scrolling part, so the button is in reach however long the questions above it are. */}
      <div className="shrink-0 border-t border-border bg-background px-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3">
        {/* The notice above is below the fold on a phone: a hidden member who has not answered is told here too. */}
        <SeenAsPointer onChoose={() => setNoticeAttention((n) => n + 1)} className="-mt-2 mb-1" />
        <Button
          className="h-12 w-full text-base"
          onClick={post}
          disabled={saving || mode === "loading" || mode === "failed"}
        >
          {saving ? "Posting…" : "Post availability"}
        </Button>
        {onMoreOptions && gate.reason !== "incomplete_profile" && (
          <button
            type="button"
            onClick={onMoreOptions}
            className="mx-auto mt-1 block min-h-11 px-3 text-sm font-semibold text-muted-foreground underline-offset-2 hover:underline"
          >
            More options
          </button>
        )}
      </div>
    </>
  );
}

import { useEffect, useId, useRef, useState } from "react";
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
import { AreaField } from "@/components/availability/AreaField";
import { SeenAsNotice, SeenAsPointer } from "@/components/profile/SeenAsNotice";
import { TierChips } from "@/components/sports/TierChips";
import { useAuth } from "@/hooks/use-auth";
import { usePostingArea } from "@/hooks/use-posting-area";
import { createAvailability } from "@/lib/availability";
import { errorText, userErrorMessage } from "@/lib/user-error";
import {
  AVAILABILITY_INTENTS,
  INTENT_LABEL,
  type AvailabilityIntent,
} from "@/lib/availability-levels";
import {
  availabilityGateMessage,
  useAvailabilityGate,
  type AvailabilityGate,
} from "@/lib/availability-gate";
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
import { useMyProfileState, type MyProfile } from "@/lib/user-prefs-store";

/** Every sport there is, the ones newcomers pick most first. */
const ALL_SPORTS = orderSportsByPriority(SPORTS).map((s) => s.name as string);

/**
 * How long closing is held back while a post is on its way. A post normally answers within a second or two; a
 * request that stalls without failing must not leave the member behind a sheet they cannot close.
 */
export const CLOSE_HELD_MS = 10_000;

/**
 * How long Post waits for the stored area when this browser holds none of its own. Where the sheet has been mounted
 * for a while the profile has answered long before it opens; at its first opening on Home it is read as it opens.
 */
export const AREA_ANSWER_MS = 10_000;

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
  /**
   * A post was stored. `stillOpen` says whether the opening that sent it is still the one on screen: a post that
   * stalls can end after its sheet was closed and opened again, and that later opening is not this post's to close.
   */
  onPosted: (stillOpen: boolean) => void;
  onMoreOptions?: () => void;
};

/**
 * "I'm available" in three taps: day, time of day, post. Sport, level and city come from the profile; "More options"
 * opens the full form for several days, a note or a travel radius.
 *
 * A member whose profile has no sport with a level yet is asked for one here, in the same sheet, and it is saved to
 * the profile when they post. The rule has not changed (a post needs a name and one sport with a level); only where
 * the question is asked has. A member who can already post sees no question.
 *
 * An adult's post needs an area as well (use-posting-area.ts): the one on the profile is filled in, and a member who has
 * none is asked "Where can you play?" here.
 */
export function QuickAvailabilitySheet({
  open,
  onOpenChange,
  onPosted,
  onMoreOptions,
}: SheetProps) {
  const { user } = useAuth();
  // Read here and not in the body, which is new at every opening: once the sheet has been mounted for a moment the
  // profile and the posting check have answered before it opens, so the area is filled in and "More options" is
  // there when it does.
  const { profile, loaded, failed, rowRead, ownName } = useMyProfileState();
  // The stored profile has answered: it was read, or it could not be (no answer for a while counts as that).
  const profileLoaded = loaded || failed;
  const gate = useAvailabilityGate();
  const [saving, setSavingState] = useState(false);
  // A new body for every opening and every account, so each opening starts from fresh defaults with nothing picked.
  const [opening, setOpening] = useState({ open, count: 0 });
  if (opening.open !== open) setOpening({ open, count: opening.count + (open ? 1 : 0) });

  // Closing is held back while a post is on its way, but never for longer than CLOSE_HELD_MS: which post this is,
  // and which one has been waited on long enough.
  const [postRun, setPostRun] = useState(0);
  const [releasedRun, setReleasedRun] = useState(0);
  const setSaving = (next: boolean) => {
    if (next) setPostRun((n) => n + 1);
    setSavingState(next);
  };
  useEffect(() => {
    if (!saving) return;
    const timer = setTimeout(() => setReleasedRun(postRun), CLOSE_HELD_MS);
    return () => clearTimeout(timer);
  }, [saving, postRun]);
  const closeHeld = saving && releasedRun !== postRun;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        // A save and a post are on their way: closing now would hide how they end. One that stalls is not waited on
        // for ever. `saving` stays as it is, so opening the sheet again cannot start a second post beside the first;
        // the toast still says how the first one ended. That holds only while this component stays mounted: every
        // page keeps it mounted once it has been opened, and none renders it only while it is open.
        if (!next && closeHeld) return;
        onOpenChange(next);
      }}
    >
      {/* dvh, not vh: the sheet scrolls inside itself, so it must fit what a phone shows with its address bar up. */}
      <SheetContent side="bottom" className="flex max-h-[92dvh] flex-col gap-0 rounded-t-3xl p-0">
        <QuickAvailabilityBody
          key={`${user?.id ?? ""}:${opening.count}`}
          userId={user?.id ?? null}
          profile={profile}
          profileLoaded={profileLoaded}
          profileRowRead={rowRead}
          ownName={ownName}
          gate={gate}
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
  profile,
  profileLoaded,
  profileRowRead,
  ownName,
  gate,
  saving,
  setSaving,
  onPosted,
  onMoreOptions,
}: {
  userId: string | null;
  profile: MyProfile | null;
  /** The stored profile has answered. Until then `profile` is this browser's copy alone. */
  profileLoaded: boolean;
  /**
   * It answered with the saved row, and `profile` is that row from then on. False after an answer: the read failed,
   * and `profile` is still what this browser last knew.
   */
  profileRowRead: boolean;
  /** The member's name as saved, or null while it is not known (`profile.name` may be a guess). */
  ownName: string | null;
  gate: AvailabilityGate;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onPosted: (stillOpen: boolean) => void;
  onMoreOptions?: () => void;
}) {
  const localSports = profile?.sports ?? [];
  const localHasLevel = localSports.some((s) => !!s.level?.tier);
  const localCity = profile?.city ?? "";
  // The profile answered without its row (the read failed, or gave no answer for a long while) and this browser
  // holds no area: the area may still be stored. The profile is not read again by itself while the page stays, so
  // the sheet's own look at it brings the area.
  const areaUnread = !!userId && profileLoaded && !profileRowRead && !localCity.trim();
  // A member with no level in this browser's copy needs the stored profile looked at: is there really none?
  const stored = useStoredSportLevels(userId, !localHasLevel || areaUnread);

  // Day, time, repeat and intents. The sport and the area follow the profile until the member touches them.
  const [base, setBase] = useState<QuickChoice>(() => quickDefaults(null));
  const [pickedSport, setPickedSport] = useState<string | null>(null);
  const [typedCity, setTypedCity] = useState<string | null>(null);
  // Levels picked in this opening, by sport. A sport listed here with null had its level taken off again.
  const [picks, setPicks] = useState<Record<string, SportLevel | null>>({});
  // Levels this opening has already saved to the profile, so trying again after a failed post never saves twice.
  const [savedLevels, setSavedLevels] = useState<Record<string, SportLevel>>({});
  // Every tier the member may have taken off again, by sport: each one drawn as picked when they changed the level
  // (their own presses, and a level this browser came to know the profile holds), what the last answered save
  // stored, and what was sent since, whether or not the answer came back. A save can reach the profile and lose its
  // answer on the way. None of these may be kept as if it had been stored before and never shown.
  const ownTiers = useRef<Record<string, string[]>>({});
  // This opening is still the one on screen. Closing the sheet, or opening it again, replaces this body.
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  // How many times Post was refused for want of a level: 0 shows no message, and each refusal says it afresh.
  const [refusals, setRefusals] = useState(0);
  const levelMissing = refusals > 0;
  // The same for want of an area.
  const [areaRefusals, setAreaRefusals] = useState(0);
  const [cameFrom] = useState<Sport | null>(() => readSportContext());
  // Raised by "Change" beside the Post button: the notice at the end of the form comes into view.
  const [noticeAttention, setNoticeAttention] = useState(0);
  const levelRef = useRef<HTMLFieldSetElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const ids = useId();

  const storedSports = stored.status === "ok" ? stored.sports : null;
  // The profile's sports, as far as the sheet knows. This browser's copy is the row once the profile's own read has
  // worked. Before that, and after a read that failed, it is only what this browser last knew: a look at the row
  // that worked says more, and a sport or a level the row no longer holds does not count.
  const merged =
    storedSports && !profileRowRead ? storedSports : mergeKnownSports(localSports, storedSports);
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

  // Decided per opening, when it is known: does the profile have a level anywhere? Once the sheet asks, it goes on
  // asking, and the order of the sports and the one picked to begin with stay as they are, so neither the question
  // nor a chip moves under the member's finger: not when their own answer is saved, and not when the profile answers
  // a moment after the sheet's own look at it, with the same sports in another order. A signed-in member never sees
  // the sports before this is decided, so the sport on the screen is the sport that is posted.
  //
  // "No question" holds only for as long as a level is known. The profile's read can answer after the sheet opened
  // and take the level out of this browser's copy (it was taken off on another device). The sheet then looks at the
  // row itself and, if that has none either, asks after all: a post never goes out for a profile with no level.
  const [asking, setAsking] = useState<boolean | null>(null);
  const [settled, setSettled] = useState<{ options: string[]; first: string | null } | null>(null);
  const decided = anyLevel ? false : stored.status === "ok" ? true : null;
  if (decided !== null && asking !== true && asking !== decided) {
    setAsking(decided);
    setSettled({
      options: quickSportOptions(knownNames, decided ? ALL_SPORTS : null),
      first: knownNames[0] ?? null,
    });
  } else if (asking === false && decided === false && settled) {
    // Not asking, and the profile's sports are no longer the ones settled on: a read of the row brought a change
    // made somewhere else. The chips follow, so the sport posted is one the profile holds. Those that stay keep
    // their place, and a new one goes last.
    const kept = settled.options.filter((name) => knownNames.includes(name));
    const options = [...kept, ...knownNames.filter((name) => !kept.includes(name))];
    const moved =
      options.length !== settled.options.length ||
      options.some((name, i) => name !== settled.options[i]);
    if (moved) {
      const first = settled.first && options.includes(settled.first) ? settled.first : null;
      setSettled({ options, first: first ?? options[0] ?? null });
      if (pickedSport && !options.includes(pickedSport)) setPickedSport(null);
    }
  }
  // A signed-in member with no level known is asked once the row has been looked at. Until that look answers,
  // neither "ask" nor "ready" would be honest.
  const mode =
    asking === true
      ? "ask"
      : anyLevel || !userId
        ? "ready"
        : stored.status === "failed"
          ? "failed"
          : "loading";

  const sportOptions = settled ? settled.options : quickSportOptions(knownNames, null);
  const firstKnown = settled ? settled.first : (knownNames[0] ?? null);
  const defaultSport =
    firstKnown ?? (mode === "ask" && cameFrom ? cameFrom : sportOptions[0]) ?? "Basketball";
  const sport = pickedSport ?? defaultSport;
  // The profile's area, as far as the sheet knows. This browser's copy is the row once the profile's own read has
  // worked. Before that, and after a read that failed, the sheet's own look at the row says more than the copy:
  // the area may have been changed, or taken off, on another device.
  const lookedCity = stored.status === "ok" ? (stored.city ?? "") : null;
  const city = typedCity ?? (profileRowRead || lookedCity === null ? localCity : lookedCity);

  // Whether the stored area is known (it may be none), and whether an answer about it can still come: from the
  // profile, or from the sheet's own look where the profile answered without its row.
  const areaKnown = (profileLoaded && profileRowRead) || stored.status === "ok";
  const areaComing = !areaKnown && (!profileLoaded || (areaUnread && stored.status !== "failed"));
  // This browser holds no area and the stored one may be on its way. Post waits for it, for AREA_ANSWER_MS at most,
  // so a quick tap cannot send a post that nobody nearby can find. Typing an area ends the wait.
  const [areaWaitOver, setAreaWaitOver] = useState(false);
  const areaPending = !!userId && areaComing && typedCity === null && !city.trim();
  useEffect(() => {
    if (!areaPending) return;
    const timer = setTimeout(() => setAreaWaitOver(true), AREA_ANSWER_MS);
    return () => clearTimeout(timer);
  }, [areaPending]);
  const waitingForArea = areaPending && !areaWaitOver;
  // No read of the profile brought the stored area, and none will: an empty field does not mean the profile has
  // none. Not said while an answer can still come, nor of an area this browser held and the member has cleared.
  const areaNotRead = !!userId && !areaKnown && !localCity.trim() && (!areaComing || areaWaitOver);
  const area = usePostingArea(
    areaKnown ? (profileRowRead ? localCity : (lookedCity ?? "")).trim() : null,
  );

  // After a refusal for want of a level: the question takes the keyboard and comes into view, once its message is
  // drawn. A question taller than the part of the sheet that scrolls is shown from its top, where it says what it
  // asks and what is missing ("nearest" would show its last chips instead); a shorter one moves no more than needed.
  useEffect(() => {
    const target = levelRef.current;
    if (!refusals || !target) return;
    target.focus({ preventScroll: true });
    const room = scrollRef.current?.clientHeight ?? 0;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({
      block: room > 0 && target.offsetHeight > room ? "start" : "nearest",
      behavior: calm ? "auto" : "smooth",
    });
  }, [refusals]);

  // The database takes the area off a post of a member whose location is hidden: it is not sent in the first place.
  const choice: QuickChoice = { ...base, sport, city: area.hidden ? "" : city };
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
    // From here on the area is the member's: a profile that answers late must not swap it under a second try. An
    // empty one is not, so it stays open for that answer to fill in.
    if (city.trim()) setTypedCity(city);
    if (mode === "loading" || mode === "failed") return;
    if (mode === "ask" && !level?.tier) {
      setRefusals((n) => n + 1);
      return;
    }
    if (area.required && !city.trim()) {
      setAreaRefusals((n) => n + 1);
      return;
    }
    // Checked before anything is saved: a time that has passed must not leave a level saved and no post.
    const { searchRadiusMi } = profile ?? {};
    const draft = buildQuickPost(choice, { sports: [{ name: sport, level }], searchRadiusMi });
    if (!draft.ok) {
      toast.error(draft.error);
      return;
    }
    setSaving(true);
    try {
      let posted = level;
      const replaces = ownTiers.current[sport] ?? [];
      // Saved when the pick is not what the profile is known to hold, and also when a tier that may be on the profile
      // is no longer picked: a save whose answer was lost may have left it there.
      const unsaved =
        !sameLevel(level, knownLevel) || replaces.some((tier) => !levelTiers(level).includes(tier));
      if (mode === "ask" && level?.tier && unsaved) {
        if (!userId) {
          toast.error(availabilityGateMessage("signed_out"));
          return;
        }
        ownTiers.current = {
          ...ownTiers.current,
          [sport]: Array.from(new Set([...replaces, ...levelTiers(level)])),
        };
        try {
          posted = await saveSportLevelToProfile({ userId, sport, level, replaces });
        } catch {
          toast.error("Couldn't save your level. Please try again.");
          return;
        }
        const saved = posted;
        // The profile now holds these tiers for the sport and no other this opening sent. Each shows as picked,
        // one the save found there and kept included, so each is the member's to take off again.
        ownTiers.current = { ...ownTiers.current, [sport]: levelTiers(saved) };
        setSavedLevels((all) => ({ ...all, [sport]: saved }));
        setPicks((all) => ({ ...all, [sport]: saved }));
      }
      const built = buildQuickPost(choice, {
        sports: [{ name: sport, level: posted }],
        searchRadiusMi,
      });
      if (!built.ok) {
        toast.error(built.error);
        return;
      }
      await createAvailability(built.payload);
      area.keep(city);
      onPosted(onScreen.current);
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
    setRefusals(0);
    // What is drawn as picked at this moment is the member's to take off, wherever it came from: a level the profile
    // turned out to hold is shown pressed exactly like one of their own.
    ownTiers.current = {
      ...ownTiers.current,
      [sport]: Array.from(new Set([...(ownTiers.current[sport] ?? []), ...levelTiers(level)])),
    };
    setPicks((all) => ({ ...all, [sport]: toggleSportTier(sport as Sport, level, tier) }));
  };

  const legend = "mb-2 text-xs font-bold uppercase text-muted-foreground";
  const helpId = `${ids}-level-help`;
  const missingId = `${ids}-level-missing`;

  return (
    <>
      {/* The title keeps its own row, beside Close: Close stays where it is while the form scrolls, and a row of
          the form passing under it would take the tap meant for Close, or lose its own to it. */}
      <SheetHeader className="shrink-0 px-6 pb-2 pr-14 pt-5 text-left">
        <SheetTitle>I'm available</SheetTitle>
      </SheetHeader>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
        <SheetDescription>Players and hosts near you will see when you can play.</SheetDescription>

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
              className="scroll-mt-2 rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

          <AreaField
            value={city}
            onChange={setTypedCity}
            hidden={area.hidden}
            cityOnly={area.cityOnly}
            required={area.required}
            becomesCity={area.becomesCity(city)}
            reading={waitingForArea}
            unread={areaNotRead}
            refusals={areaRefusals}
            labelClassName={legend}
          />

          {/* How others will see this post: a hidden member is "Player" to them, and can choose here. */}
          <SeenAsNotice context="post" name={ownName} attention={noticeAttention} />
        </div>
      </div>

      {/* Outside the scrolling part, so the button is in reach however long the questions above it are. */}
      <div className="shrink-0 border-t border-border bg-background px-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3">
        {/* The notice above is below the fold on a phone: a hidden member who has not answered is told here too. */}
        <SeenAsPointer onChoose={() => setNoticeAttention((n) => n + 1)} className="-mt-2 mb-1" />
        <Button
          className="h-12 w-full text-base"
          onClick={post}
          disabled={saving || waitingForArea || mode === "loading" || mode === "failed"}
        >
          {/* The reason for the wait is said here too: the line under Area is below the fold on a phone. */}
          {saving ? "Posting…" : waitingForArea ? "Getting your area…" : "Post availability"}
        </Button>
        {onMoreOptions && gate.reason !== "incomplete_profile" && (
          <button
            type="button"
            onClick={onMoreOptions}
            // A post is on its way: the full form opened now could send a second one beside it.
            disabled={saving}
            className="mx-auto mt-1 block min-h-11 px-3 text-sm font-semibold text-muted-foreground underline-offset-2 hover:underline disabled:pointer-events-none disabled:opacity-50"
          >
            More options
          </button>
        )}
      </div>
    </>
  );
}

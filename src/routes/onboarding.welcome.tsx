import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { useEffect, useRef, useState } from "react";
import { trackEvent } from "@/lib/analytics";
import { z } from "zod";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useMyBirthdayLock } from "@/lib/birthday-lock";
import { useIsGuardianAccount } from "@/components/child/GuardianProfileCard";
import { useAccountType, type AccountType } from "@/lib/account-type";
import {
  setFeedPrefsWhileClientHolds,
  suggestedUsername,
  useMyProfileState,
  type ProfileLink,
  type ProfileOverrides,
} from "@/lib/user-prefs-store";
import { cityAt } from "@/lib/area-point";
import type { LatLng } from "@/lib/geo";
import { validateProfileSafety } from "@/lib/profile-payload";
import {
  graduatingYear,
  profileRowFromForm,
  savedProfileFrom,
  saveProfileForm,
  type SavedProfile,
} from "@/lib/profile-form-save";
import { chosenDistanceMi, distanceLimitMi } from "@/lib/distance";
import { validateBirthday } from "@/components/profile/ProfileFormPrimitives";
import { birthdayRequiresParentalConsent } from "@/lib/age-policy";
import { cohortFromBirthday } from "@/lib/child-policy";
import { isManagedUser } from "@/lib/managed-children";
import {
  ProfileBasicsFields,
  type ProfileBasicsValue,
} from "@/components/profile/ProfileBasicsFields";
import { ProfileSportsFields, type SportEntry } from "@/components/profile/ProfileSportsFields";
import { SportPicker } from "@/components/sports/SportPicker";
import { ProfileLinksFields, validateProfileUrl } from "@/components/profile/ProfileLinksFields";
import { useAutosave } from "@/hooks/use-autosave";
import { SaveStatus } from "@/components/SaveStatus";
import { clearSportContext, readSportContext } from "@/lib/sport-hubs";
import { SetupLevelPrompt } from "@/components/onboarding/SetupLevelPrompt";
import { SetupLocationStep } from "@/components/onboarding/SetupLocationStep";
import { lacksLevel, levelIntro, shouldAskForLevel } from "@/lib/setup-level";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { PrimaryCTA } from "@/components/PrimaryCTA";
import { ErrorState } from "@/components/ui/error-state";
import { LoadingState } from "@/components/ui/loading-state";
import { userErrorMessage } from "@/lib/user-error";

const searchSchema = z.object({
  type: z.enum(["player", "team", "trainer", "gym"]).optional(),
  /** Same-origin path to return to once setup is done (e.g. /create). */
  next: z.string().optional(),
});

/** Only accept an in-app path, never another origin or an onboarding loop. */
function safeNext(next: string | undefined): string | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\"))
    return null;
  if (next.startsWith("/onboarding") || next.startsWith("/auth")) return null;
  return next;
}

export const Route = createFileRoute("/onboarding/welcome")({
  head: () =>
    pageHead({
      path: "/onboarding/welcome",
      title: "Set up your profile — BallaCity",
      description:
        "Add your sports, skill levels, location, and availability to finish setting up BallaCity.",
      noindex: true,
    }),
  validateSearch: searchSchema,
  component: OnboardingWelcomePage,
});

type NextStep = { title: string; body: string };

const NEXT_STEPS: Record<
  Exclude<AccountType, "player">,
  { title: string; steps: NextStep[]; cta: string; goto: string }
> = {
  team: {
    title: "Set up your team",
    cta: "Create team profile",
    goto: "/teams/create",
    steps: [
      {
        title: "Team profile",
        body: "Name, sport, colors, and a cover image so players recognize you.",
      },
      { title: "Roster & positions", body: "Add players and mark open spots you need to fill." },
      { title: "Host your first game", body: "Publish pickups, tryouts, or practices in seconds." },
    ],
  },
  trainer: {
    title: "Set up your trainer profile",
    cta: "Create trainer profile",
    goto: "/trainers/create",
    steps: [
      {
        title: "Your sport & credentials",
        body: "Pick a primary sport, add certifications, and describe your style.",
      },
      {
        title: "Venues & availability",
        body: "Add locations and weekly windows so athletes can book you.",
      },
      {
        title: "Accept sessions",
        body: "Approve or decline requests and message athletes directly.",
      },
    ],
  },
  gym: {
    title: "Set up your gym",
    cta: "Create gym profile",
    goto: "/orgs/create",
    steps: [
      { title: "Gym profile", body: "Name, address, and photos so members can find you." },
      { title: "Invite trainers", body: "Link the trainers who run sessions at your gym." },
      { title: "Publish programs", body: "Post clinics, camps, and open games to your community." },
    ],
  },
};

function OnboardingWelcomePage() {
  const nav = useNavigate();
  const { type: typeFromSearch } = Route.useSearch();
  const { user, loading: authLoading } = useAuth();
  const { accountType, loading: typeLoading, refetch: refetchType } = useAccountType();
  const guardian = useIsGuardianAccount();
  const type: AccountType | null = typeFromSearch ?? accountType;

  useEffect(() => {
    if (authLoading) return;
    if (!user) nav({ to: "/auth", search: { next: "/onboarding/welcome" } });
  }, [user, authLoading, nav]);

  // Parents never see the athlete setup — send them to add their child.
  const sendGuardianAway = guardian.isGuardian && (!type || type === "player");
  // Only the athlete setup waits on the guardian check: a team, trainer or gym setup never needs its answer, and an
  // account type that did not load shows the page below either way.
  const playerSetup = type === "player";
  // A guardian check that failed (or ran past its deadline) is not a "no": it must not open the athlete setup for a
  // parent either.
  const guardianUnknown = guardian.isError && playerSetup;
  useEffect(() => {
    if (sendGuardianAway) {
      nav({ to: "/players/add", search: { from: "onboarding" } as never, replace: true });
    }
  }, [sendGuardianAway, nav]);

  if (authLoading || typeLoading || (playerSetup && guardian.loading) || sendGuardianAway) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background">
        <LoadingState label="Loading your account…" />
      </div>
    );
  }
  // The lookup finished without an answer (offline, or the request failed): say
  // so and offer a way on, instead of leaving a blank page. The same when the
  // guardian check failed for a player setup.
  if (!type || guardianUnknown) {
    return (
      <OnboardingShell
        title="We couldn't load your account"
        description="Check your connection and try again. Nothing you entered has been lost."
      >
        <div className="space-y-2">
          <PrimaryCTA
            type="button"
            onClick={() => {
              if (!type) refetchType();
              if (guardian.isError) guardian.refetch();
            }}
          >
            Try again
          </PrimaryCTA>
          <button
            type="button"
            onClick={() => nav({ to: "/feed" })}
            className="w-full rounded-full border border-border bg-surface px-4 py-2.5 text-sm font-semibold"
          >
            Skip to the feed
          </button>
        </div>
      </OnboardingShell>
    );
  }

  // Per account: what one member typed is never saved for the next.
  return <OnboardingWizard key={user?.id} type={type} />;
}

/** How far away games may be, as setup offers it: a stop of the slider, near enough to go to after work. */
const OFFERED_DISTANCE_MI = 10;
/** How long Continue waits for the name of the city that "Use my location" is looking up. */
const CITY_ANSWER_MS = 3_000;

/** The Basics fields for a stored profile; what it does not have is empty. */
function basicsOf(profile: ProfileOverrides): ProfileBasicsValue {
  return {
    name: profile.name ?? "",
    username: profile.username ?? "",
    avatar: profile.avatar ?? "",
    avatarUrl: profile.avatarUrl,
    coverUrl: profile.coverUrl,
    city: profile.city ?? "",
    bio: profile.bio ?? "",
    birthday: profile.birthday ?? "",
    graduatingClass: profile.graduatingClass != null ? String(profile.graduatingClass) : "",
  };
}

/** What the server holds, in the form's own terms, so that only what the form shows differently is saved. */
function savedProfileOf(userId: string, saved: ProfileOverrides): SavedProfile {
  const sports = (saved.sports ?? []) as SportEntry[];
  const row = profileRowFromForm(userId, {
    ...basicsOf(saved),
    searchRadiusMi: saved.searchRadiusMi ?? null,
    sports,
    links: saved.links ?? [],
  });
  // Without initials of its own, the row makes none from the name.
  return savedProfileFrom(
    saved.avatar ? row : { ...row, avatar_initials: "" },
    sports,
    Object.keys(saved).length === 0,
  );
}

function OnboardingWizard({ type }: { type: AccountType }) {
  const nav = useNavigate();
  const { next } = Route.useSearch();
  const returnTo = safeNext(next) ?? "/feed";
  const { user } = useAuth();
  const { profile, saved, failed: profileFailed, retry: retryProfile } = useMyProfileState(user);
  const queryClient = useQueryClient();

  const isPlayer = type === "player";
  const nextCfg = isPlayer ? null : NEXT_STEPS[type as Exclude<AccountType, "player">];

  // Links are optional, so they live inside the Basics step behind a
  // disclosure rather than costing everyone a whole step of their own.
  // Each step has one heading, and it is what the step asks.
  const locationStep = 2;
  const headings = isPlayer
    ? ["About you", "What do you play?", "Where do you play?"]
    : ["About you", "Your sports", "Where are you based?", nextCfg!.title];

  const { data: birthdayLock } = useMyBirthdayLock(Boolean(user));
  const [step, setStep] = useState(0);
  // Continue stops once on Sports to say what a level is for: not yet, showing, or done with.
  const [levelPrompt, setLevelPrompt] = useState<"unasked" | "open" | "closed">("unasked");
  // "Skip for now" goes away with the step it sits on, unlike Continue, which stays. The keyboard and a screen
  // reader go to the heading of the step that replaced it, at the top of that step.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [skipped, setSkipped] = useState(0);
  useEffect(() => {
    if (skipped) headingRef.current?.focus();
  }, [skipped]);
  // A step starts at its question, however far down the one before it was left.
  const stepShown = useRef(step);
  useEffect(() => {
    if (stepShown.current !== step) window.scrollTo(0, 0);
    stepShown.current = step;
  }, [step]);
  const [saving, setSaving] = useState(false);
  const [prefilled, setPrefilled] = useState(false);
  const [birthdayError, setBirthdayError] = useState<string | null>(null);
  // Links sit behind a disclosure on the Basics step; a bad one must open it.
  const [linksOpen, setLinksOpen] = useState(false);

  const [basics, setBasics] = useState<ProfileBasicsValue>(() => basicsOf({}));
  const [sports, setSports] = useState<SportEntry[]>([]);
  const [links, setLinks] = useState<ProfileLink[]>([]);
  // How far away games may be, in miles. Null until the member chose it: with the slider, or by going on from Location
  // with what is offered there. It hides games on Home, so it is never saved on the way to something else.
  const [distanceMi, setDistanceMi] = useState<number | null>(null);
  /** The profile had a distance when setup was opened. */
  const [hadDistance, setHadDistance] = useState(false);

  // "Use my location" looks up the city as well, and Continue takes it along if it comes soon.
  const cityComing = useRef<Promise<string | null> | null>(null);
  const [waitingForCity, setWaitingForCity] = useState(false);
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);
  const findCity = async (position: Promise<LatLng | null>) => {
    // From the press on: the device can take longer to answer than the member to go on.
    const lookup = position.then((at) => (at && !leftRef.current ? cityAt(at) : null));
    cityComing.current = lookup;
    const city = await lookup;
    if (cityComing.current === lookup) cityComing.current = null;
    // One they typed meanwhile stays.
    if (city) setBasics((b) => (b.city.trim() ? b : { ...b, city }));
  };

  // One save at a time, and each sends only what differs from what the server holds.
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const savedProfile = useRef<SavedProfile | null>(null);
  // What accepted saves changed, until the feed's copy has it.
  const owedToFeed = useRef({ sports: [] as SportEntry["name"][], distance: false });

  // Prefill from the same profile store Edit profile uses so returning users edit
  // rather than re-enter. We wait for `saved` because until the saved row
  // resolves the store returns auth-derived fallbacks (email local-part as name,
  // no sports) that would overwrite real data.
  useEffect(() => {
    if (!user || !profile || !saved || prefilled) return;
    // What the form suggests below (a name, a username, a sport) is not in here, so the first save sends it.
    savedProfile.current = savedProfileOf(user.id, saved);
    setBasics({ ...basicsOf(profile), username: profile.username || suggestedUsername(user) });
    // A new account that arrived through a sport hub starts with that sport;
    // existing sports are never replaced.
    const arrived = readSportContext();
    setSports(
      (profile.sports ?? []).length === 0 && arrived
        ? [{ name: arrived }]
        : ((profile.sports ?? []) as SportEntry[]),
    );
    clearSportContext();
    setLinks(profile.links ?? []);
    if ((profile.links ?? []).length > 0) setLinksOpen(true);
    setDistanceMi(profile.searchRadiusMi ?? null);
    setHadDistance(chosenDistanceMi(profile.searchRadiusMi) != null);

    setPrefilled(true);
  }, [user, profile, saved, prefilled]);

  const runSave = async (chosenMi: number | null, foundCity: string | null) => {
    if (!user || !savedProfile.current) {
      toast.error("Sign in to save");
      return false;
    }
    if (!basics.name.trim()) {
      toast.error("Name is required");
      setStep(0);
      return false;
    }
    const birthdayErr = validateBirthday(basics.birthday);
    if (birthdayErr) {
      setBirthdayError(birthdayErr);
      toast.error(birthdayErr);
      setStep(0);
      return false;
    }
    if (basics.graduatingClass.trim() && !graduatingYear(basics.graduatingClass)) {
      toast.error("Graduating class must be a valid year");
      setStep(0);
      return false;
    }
    const row = profileRowFromForm(user.id, {
      ...basics,
      city: foundCity ?? basics.city,
      searchRadiusMi: chosenMi,
      sports,
      links,
    });
    const safetyErr = validateProfileSafety({
      username: basics.username,
      name: row.display_name,
      birthday: row.birthday,
    });
    if (safetyErr) {
      toast.error(safetyErr);
      setStep(0);
      return false;
    }
    if (links.some((l) => validateProfileUrl(l.url) !== null)) {
      toast.error("Fix your profile links");
      setLinksOpen(true);
      setStep(0);
      return false;
    }

    setSaving(true);
    try {
      const { columns, addedSports } = await saveProfileForm(savedProfile.current, row, sports);

      // The feed's copy gets only what was changed here: the sports added and the distance. This screen does not run
      // the feed's sync. They go into the copy only while the browser client still holds the account this save was made
      // for: a save that resumes after a sign-out or an account switch leaves the copy and its owner as they are, and
      // the rest of the save goes on as before. When the client holds it, the copy is first claimed for this account: a
      // copy never synced becomes this account's, and one last synced for another account becomes one whose owner cannot
      // be read. So a no-row first read sent after this adopts these sports and this distance only when it is this
      // account's and the copy was never synced or already this account's. A first read of this account's that is out
      // when this lands, and was sent on another account's copy or on one whose owner cannot be read, keeps none of
      // them: the account gets its row exactly, or the defaults when it has none (src/hooks/use-feed-prefs-sync.ts).
      const owed = owedToFeed.current;
      owed.distance ||= "search_radius_mi" in columns;
      owed.sports = [...owed.sports, ...addedSports].filter((name) =>
        sports.some((s) => s.name === name),
      );
      if (owed.sports.length > 0 || owed.distance) {
        const written = await setFeedPrefsWhileClientHolds(user.id, (current) => ({
          ...current,
          // A stored sports value that is not a list counts as none, so it is never spread into letters.
          preferredSports: Array.from(
            new Set([
              ...owed.sports,
              ...(Array.isArray(current.preferredSports) ? current.preferredSports : []),
            ]),
          ),
          ...(owed.distance ? { maxDistanceMi: distanceLimitMi(chosenMi) } : {}),
        }));
        if (written) owedToFeed.current = { sports: [], distance: false };
      }

      await queryClient.invalidateQueries({
        predicate: (q) => {
          const k = q.queryKey?.[0];
          return (
            typeof k === "string" &&
            (k.startsWith("feed") || k.startsWith("games") || k === "profile" || k === "me")
          );
        },
      });
      return true;
    } catch (err) {
      toast.error(userErrorMessage(err, "Couldn't save your profile. Please try again."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Collapses concurrent submissions (double taps, retry while pending) into a
  // single in-flight save.
  const save = (chosenMi = distanceMi, foundCity: string | null = null) => {
    if (inFlightRef.current) return inFlightRef.current;
    const p = runSave(chosenMi, foundCity).finally(() => {
      inFlightRef.current = null;
    });
    inFlightRef.current = p;
    return p;
  };

  const autosave = useAutosave({
    value: { basics, sports, links, distanceMi },
    // Only after prefill so the debounce can't write placeholder values back
    // over the saved profile row.
    enabled: !!user && prefilled,
    validate: () => {
      if (!basics.name.trim()) return "name is required";
      const err = validateBirthday(basics.birthday);
      if (err) return err.toLowerCase();
      if (links.some((l) => validateProfileUrl(l.url) !== null)) return "fix your profile links";
      return null;
    },
    save: async () => {
      // A save that Continue started may have sent an older value: this one waits for it, then goes too.
      while (inFlightRef.current) await inFlightRef.current;
      const ok = await save();
      if (!ok) throw new Error("Couldn't save your profile");
    },
  });

  const isLast = step === headings.length - 1;
  const busy = saving || waitingForCity;

  const onNext = async () => {
    // Save once the profile steps are complete (before location/next-steps handoff).
    if (step === locationStep) {
      // Going on takes the distance that is offered. One that was already saved stays as it is.
      const chosenMi = distanceMi ?? OFFERED_DISTANCE_MI;
      setDistanceMi(chosenMi);
      let foundCity: string | null = null;
      if (cityComing.current && !basics.city.trim()) {
        setWaitingForCity(true);
        const tooLong = new Promise<null>((r) => setTimeout(() => r(null), CITY_ANSWER_MS));
        foundCity = await Promise.race([cityComing.current, tooLong]);
        setWaitingForCity(false);
        // They left instead, and what the form held was saved as they did (use-autosave.ts).
        if (leftRef.current) return;
      }
      // A save that is still out may have sent less than this.
      while (inFlightRef.current) await inFlightRef.current;
      const ok = await save(chosenMi, foundCity);
      if (!ok) return;
    }

    if (isLast) {
      trackEvent("onboarding_complete", { account_type: type });
      // Under-13 members finish in the parental-consent flow, not the feed.
      if (birthdayRequiresParentalConsent(basics.birthday)) {
        nav({ to: "/onboarding/child" });
        return;
      }
      if (nextCfg) nav({ to: nextCfg.goto, search: { finish: 1 } as never });
      else nav({ href: returnTo } as never);
      return;
    }
    // Once: a player leaving Sports without a level is told what it is for. Continue again, or "Skip for now",
    // moves on.
    const asked = levelPrompt !== "unasked";
    if (shouldAskForLevel({ isPlayer, onSportsStep: step === 1, sports, asked })) {
      setLevelPrompt("open");
      return;
    }
    if (asked) setLevelPrompt("closed");
    setStep((s) => s + 1);
  };

  return (
    <OnboardingShell
      step={step + 1}
      steps={headings.length}
      title={headings[step]}
      titleRef={headingRef}
      // A player's profile starts hidden, so "people can find you" would not be true of it. What is true: a host
      // sees who is asking to join.
      description={
        step === locationStep
          ? "So you see games near you and how far away they are. You can change it any time."
          : step > 0
            ? undefined
            : isPlayer
              ? "Add the basics so hosts know who's asking to join. You can change any of it later."
              : "Add the basics so people can find and trust you. You can change any of it later."
      }
      footer={
        <button
          type="button"
          onClick={() => nav({ href: returnTo } as never)}
          className="underline-offset-2 hover:underline"
        >
          I&apos;ll do this later
        </button>
      }
    >
      {/* Until the saved profile is read there is no form: an empty one would be saved over it. */}
      {!prefilled ? (
        profileFailed ? (
          <ErrorState title="Couldn't load your profile." onRetry={retryProfile} />
        ) : (
          <LoadingState label="Loading your profile…" />
        )
      ) : (
        <div>
          {/* In the space the frame leaves above a step, so that nothing moves when it appears. */}
          <div className="-mt-4 mb-2 flex h-6 items-center justify-end">
            <SaveStatus {...autosave} variant="pill" />
          </div>

          {step === 0 && (
            <>
              <ProfileBasicsFields
                userId={user?.id}
                value={basics}
                birthdayError={birthdayError}
                birthdayLocked={birthdayLock?.locked === true}
                compact
                onChange={(patch) => {
                  setBasics((b) => ({ ...b, ...patch }));
                  if ("birthday" in patch) setBirthdayError(validateBirthday(patch.birthday ?? ""));
                }}
              />
              <details
                open={linksOpen}
                onToggle={(e) => setLinksOpen(e.currentTarget.open)}
                className="mt-4 rounded-2xl border border-border bg-surface p-3"
              >
                <summary className="cursor-pointer text-sm font-semibold">
                  Add links (optional)
                </summary>
                <div className="mt-3">
                  <ProfileLinksFields links={links} onChange={setLinks} />
                </div>
              </details>
            </>
          )}

          {step === 1 && (
            <>
              <SportPicker sports={sports} onChange={setSports} />
              <div className="mt-5">
                <ProfileSportsFields
                  sports={sports}
                  onChange={setSports}
                  hideAdd
                  intro={
                    isPlayer ? (
                      <p className="mb-3 text-xs text-muted-foreground">
                        {levelIntro(basics.birthday)}
                      </p>
                    ) : undefined
                  }
                  after={
                    levelPrompt === "open" && lacksLevel(sports) ? (
                      <SetupLevelPrompt
                        sports={sports}
                        onSkip={() => {
                          setLevelPrompt("closed");
                          setStep((s) => s + 1);
                          setSkipped((n) => n + 1);
                        }}
                      />
                    ) : undefined
                  }
                />
              </div>
            </>
          )}

          {step === locationStep && (
            // While Continue waits for the city, what it is about to save stays as it is.
            <div inert={waitingForCity} className="inert:opacity-60">
              <SetupLocationStep
                value={{ city: basics.city, searchRadiusMi: distanceMi ?? OFFERED_DISTANCE_MI }}
                onChange={({ city, searchRadiusMi }) => {
                  if (city !== undefined) setBasics((b) => ({ ...b, city }));
                  if (searchRadiusMi != null) setDistanceMi(searchRadiusMi);
                }}
                travels={hadDistance}
                // The city is on their profile. A younger member, or one we do not know the age of, puts it there
                // themselves or not at all.
                findCity={
                  cohortFromBirthday(basics.birthday) === "adult" && !isManagedUser(user)
                    ? findCity
                    : undefined
                }
              />
            </div>
          )}

          {step === 3 && nextCfg && (
            <ol className="space-y-2">
              {nextCfg.steps.map((s, i) => (
                <li
                  key={s.title}
                  className="flex items-start gap-3 rounded-2xl border border-border/60 bg-surface p-4"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-lime-gradient text-xs font-bold text-primary-foreground">
                    {i + 1}
                  </div>
                  <div>
                    <div className="text-sm font-semibold">{s.title}</div>
                    <div className="mt-1 text-xs text-muted-foreground">{s.body}</div>
                  </div>
                </li>
              ))}
            </ol>
          )}

          <div className="mt-6 space-y-2">
            <PrimaryCTA type="button" onClick={onNext} loading={busy}>
              {isLast ? (nextCfg ? nextCfg.cta : "Continue to feed") : "Continue"}
            </PrimaryCTA>
            {/* The first step is where setup starts: the role was chosen before it. */}
            {step > 0 ? (
              <button
                type="button"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                disabled={busy}
                className="w-full rounded-full border border-border bg-surface px-4 py-2.5 text-sm font-semibold disabled:opacity-40"
              >
                Back
              </button>
            ) : null}
          </div>
        </div>
      )}
    </OnboardingShell>
  );
}

import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { ArrowLeft, Check, Plus, Users, Trophy, BarChart3, CreditCard } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { User } from "@supabase/supabase-js";
import { toast } from "sonner";
import { SPORTS, type Sport } from "@/lib/sample-data";
import { validateProfileSafety } from "@/lib/profile-payload";
import {
  graduatingYear,
  profileRowFromForm,
  savedProfileFrom,
  saveProfileForm,
  type SavedProfile,
} from "@/lib/profile-form-save";

import type { ProfileSyncInput } from "@/lib/availability-sync";
import {
  useMyProfileState,
  useFeedPrefs,
  setFeedPrefsWhileClientHolds,
  DEFAULT_PREFS,
  type MyProfile,
  type ProfileLink,
} from "@/lib/user-prefs-store";
import { useMyOrgs } from "@/lib/org-store";
import { OrgCard } from "@/components/OrgCard";
import { listTrainerOrgs } from "@/lib/trainer-orgs.functions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getCurrentUser, useAuth } from "@/hooks/use-auth";
import { Dumbbell } from "lucide-react";

import {
  Section,
  Field,
  Input,
  Toggle,
  validateBirthday,
} from "@/components/profile/ProfileFormPrimitives";
import { ProfileBasicsFields } from "@/components/profile/ProfileBasicsFields";
import { ProfileSportsFields } from "@/components/profile/ProfileSportsFields";
import { SportPicker } from "@/components/sports/SportPicker";
import { ProfileLocationFields } from "@/components/profile/ProfileLocationFields";
import { ProfileLinksFields, validateProfileUrl } from "@/components/profile/ProfileLinksFields";

import { useAutosave } from "@/hooks/use-autosave";
import { useMyProfiles } from "@/lib/account-profiles";
import { SaveStatus } from "@/components/SaveStatus";
import { useMyBirthdayLock } from "@/lib/birthday-lock";
import { ErrorState } from "@/components/ui/error-state";
import { LoadingState } from "@/components/ui/loading-state";
import { useAuthSearchHere } from "@/lib/auth-return";
import { validateProfileEditSearch } from "@/lib/profile-return";
import { userErrorMessage } from "@/lib/user-error";

export const Route = createFileRoute("/profile/edit")({
  head: () =>
    pageHead({
      path: "/profile/edit",
      title: "Edit your profile — BallaCity",
      description: "Update your sports, skill levels, photos, location, and links.",
      noindex: true,
    }),
  // WP 4.1: `returnTo` brings the member back to where they started (for example posting availability) once the
  // profile is saved. Only a path on this site gets through, so it can never be an open redirect.
  validateSearch: validateProfileEditSearch,
  component: EditProfile,
});

function EditProfile() {
  const { user, loading } = useAuth();
  const authSearch = useAuthSearchHere();
  const [confirmedUser, setConfirmedUser] = useState<User | null>(null);
  const profileUser = user ?? confirmedUser;
  const { profile, saved, loaded, failed, retry } = useMyProfileState(profileUser);
  const nav = useNavigate();
  const { returnTo } = Route.useSearch();
  // Back to where the member came from (already checked by validateSearch), else the profile.
  const leave = () => (returnTo ? nav({ href: returnTo }) : nav({ to: "/profile" }));

  useEffect(() => {
    if (user) setConfirmedUser(user);
  }, [user]);

  useEffect(() => {
    if (loading || profileUser) return;
    let cancelled = false;
    getCurrentUser().then((currentUser) => {
      if (!cancelled && currentUser) setConfirmedUser(currentUser);
      if (!cancelled && !currentUser) setConfirmedUser(null);
    });
    return () => {
      cancelled = true;
    };
  }, [loading, profileUser, nav]);

  if (loading || (profileUser && !loaded && !failed)) {
    return (
      <div className="grid min-h-dvh place-items-center">
        <LoadingState label="Loading your profile…" />
      </div>
    );
  }
  if (!profileUser) {
    return (
      <div className="page-shell-content flex min-h-dvh flex-col items-center justify-center text-center">
        <h1 className="page-title">Sign in to edit your profile</h1>
        <p className="mt-2 page-subtitle">Profile changes are saved to your account.</p>
        <Link
          to="/auth"
          search={authSearch}
          className="mt-6 rounded-full bg-lime-gradient px-6 py-3 text-sm font-bold text-primary-foreground"
        >
          Sign in
        </Link>
      </div>
    );
  }
  // Without the saved profile there is nothing to edit: a form filled from anything else would be saved over it.
  if (!loaded || !profile) {
    return (
      <div className="page-shell-content flex min-h-dvh flex-col justify-center">
        <ErrorState
          title="Couldn't load your profile."
          onRetry={retry}
          secondaryAction={
            <button
              type="button"
              onClick={() => void leave()}
              className="rounded-full border border-border px-5 py-2.5 text-sm font-bold"
            >
              Go back
            </button>
          }
        />
      </div>
    );
  }
  return (
    <EditProfileForm
      key={profileUser.id}
      profileUser={profileUser}
      profile={profile}
      isNew={Object.keys(saved ?? {}).length === 0}
      leave={leave}
    />
  );
}

/** A refusal of the form's own, which it said as it refused. "Done" does not say it a second time in other words. */
class SaidRefusal extends Error {}

/** The form, filled once from the saved profile: from then on it holds what the member sees and changes. */
function EditProfileForm({
  profileUser,
  profile,
  isNew,
  leave,
}: {
  profileUser: User;
  profile: MyProfile;
  /** The member has no saved profile yet. */
  isNew: boolean;
  leave: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const myOrgs = useMyOrgs();

  const { data: allGyms = [] } = useQuery({
    queryKey: ["profile-edit", "my-gyms"],
    queryFn: () => listTrainerOrgs({ data: {} }),
    staleTime: 30_000,
  });
  const prefs = useFeedPrefs();
  const { active: activeProfile, loading: accountTypeLoading } = useMyProfiles();
  // Date of birth is locked once saved; corrections go through support review.
  const { data: birthdayLock } = useMyBirthdayLock();
  const showOrgs = !accountTypeLoading && !!activeProfile && activeProfile.kind !== "player";

  const [name, setName] = useState(profile.name);
  const [username, setUsername] = useState(profile.username);
  const [avatar, setAvatar] = useState(profile.avatar);
  const [avatarUrl, setAvatarUrl] = useState<string | undefined>(profile.avatarUrl);
  const [coverUrl, setCoverUrl] = useState<string | undefined>(profile.coverUrl);
  const [city, setCity] = useState(profile.city);
  const [bio, setBio] = useState(profile.bio);
  const [birthday, setBirthday] = useState<string>(profile.birthday ?? "");
  const [graduatingClass, setGraduatingClass] = useState<string>(
    profile.graduatingClass != null ? String(profile.graduatingClass) : "",
  );
  const [birthdayError, setBirthdayError] = useState<string | null>(null);
  // Location preference: saved search radius, canonical in miles.
  const [searchRadiusMi, setSearchRadiusMi] = useState<number>(
    profile.searchRadiusMi ?? prefs.maxDistanceMi ?? 25,
  );
  const [sports, setSports] = useState(profile.sports);
  const [links, setLinks] = useState<ProfileLink[]>(profile.links);
  const syncToastShownRef = useRef(false);
  const [preferredSports, setPreferredSports] = useState<Sport[]>(prefs.preferredSports);
  /** The feed's sports as last saved: another list was picked on this screen, and is the person's own. */
  const savedFeedSports = useRef(preferredSports);
  // What accepted saves changed, until the feed's copy and the open posts really have it: the next save, or Try again,
  // sends again what failed.
  const feedRadiusOwed = useRef(false);
  const owedToPosts = useRef<ProfileSyncInput>({});

  const toggleSport = (s: Sport) => {
    setPreferredSports((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  };

  const linkErrors = links.map((l) => validateProfileUrl(l.url));

  const validate = (): string | null => {
    if (!name.trim()) return "name is required";
    if (linkErrors.some((e) => e !== null)) return "fix your profile links";
    const birthdayErr = validateBirthday(birthday);
    if (birthdayErr) return birthdayErr.toLowerCase();
    if (graduatingClass.trim() && !graduatingYear(graduatingClass))
      return "graduating class must be a year";
    return null;
  };

  const buildRow = () =>
    profileRowFromForm(profileUser.id, {
      name,
      username,
      avatar,
      avatarUrl,
      coverUrl,
      city,
      bio,
      birthday,
      graduatingClass,
      searchRadiusMi,
      sports,
      links,
    });
  // The form as it was filled: opening it saves nothing.
  const savedProfile = useRef<SavedProfile | null>(null);
  savedProfile.current ??= savedProfileFrom(buildRow(), sports, isNew);

  const persist = async () => {
    const row = buildRow();

    // Minor-safety: refuse identifying usernames before hitting the database.
    const safetyErr = validateProfileSafety({
      username,
      name: row.display_name,
      birthday: row.birthday,
    });
    if (safetyErr) {
      toast.error(safetyErr);
      throw new SaidRefusal(safetyErr);
    }

    const saved = await saveProfileForm(savedProfile.current!, row, sports);
    const { columns } = saved;

    // The open availability posts follow the sports, levels and location, again only what was changed here.
    const owed = owedToPosts.current;
    if ("city" in columns) owed.city = columns.city;
    if ("search_radius_mi" in columns) owed.searchRadiusMi = searchRadiusMi;
    if (saved.removedSports.length > 0 || saved.changedLevels.length > 0 || owed.sports) {
      owed.sports = saved.sports;
      // A sport that is back by now stays on the posts.
      owed.removedSports = [...(owed.removedSports ?? []), ...saved.removedSports].filter(
        (name) => !saved.sports.some((s) => s.name === name),
      );
      owed.changedLevels = [...(owed.changedLevels ?? []), ...saved.changedLevels];
    }

    // The feed's copy gets only what was changed here: the distance when the radius changed, and the sports when they
    // were picked on this screen. This screen does not run the feed's sync. Everything else in the copy (saved views,
    // active view, other filters) stays as it is at the time of the write.
    // That happens only while the browser client still holds the account this save was made for: a save that resumes
    // after a sign-out or an account switch leaves the copy and its owner as they are, and the rest of the save goes on
    // as before. When the client holds it, the copy is first claimed for this account: a copy never synced becomes this
    // account's, and one last synced for another account becomes one whose owner cannot be read. So a no-row first read
    // sent after this adopts what was set here only when it is this account's and the copy was never synced or already
    // this account's. A first read of this account's that is out when this lands, and was sent on another account's copy
    // or on one whose owner cannot be read, keeps none of it: the account gets its row exactly, or the defaults when it
    // has none (src/hooks/use-feed-prefs-sync.ts).
    const feedSportsPicked = preferredSports !== savedFeedSports.current;
    if ("search_radius_mi" in columns) feedRadiusOwed.current = true;
    if (feedSportsPicked || feedRadiusOwed.current) {
      const written = await setFeedPrefsWhileClientHolds(profileUser.id, (current) => ({
        ...current,
        ...(feedSportsPicked ? { preferredSports, sportsPicked: true as const } : {}),
        ...(feedRadiusOwed.current ? { maxDistanceMi: searchRadiusMi } : {}),
      }));
      if (written) {
        savedFeedSports.current = preferredSports;
        feedRadiusOwed.current = false;
      }
    }

    // The chats and lists that show this member keep their name and photo for hours.
    if ("display_name" in columns || "avatar_initials" in columns || "avatar_url" in columns) {
      const { invalidateUserAvatar } = await import("@/lib/user-avatars");
      invalidateUserAvatar(profileUser.id);
    }
    // A stored birthday is locked from now on.
    if (columns.birthday) {
      await queryClient.invalidateQueries({ queryKey: ["birthday-lock"] });
    }
    // Same keys onboarding invalidates, so either screen sees fresh values.
    await queryClient.invalidateQueries({
      predicate: (q) => {
        const k = q.queryKey?.[0];
        return (
          typeof k === "string" &&
          (k.startsWith("feed") || k.startsWith("games") || k === "profile" || k === "me")
        );
      },
    });

    // Mirror them onto my open availability posts.
    if (Object.keys(owed).length === 0) return;
    const { syncAvailabilitiesFromProfile } = await import("@/lib/availability-sync");
    const syncedPosts = await syncAvailabilitiesFromProfile(profileUser.id, owed);
    if (syncedPosts === null) return;
    owedToPosts.current = {};
    if (syncedPosts > 0) {
      await queryClient.invalidateQueries({ queryKey: ["my-availabilities"] });
      await queryClient.invalidateQueries({ queryKey: ["availabilities"] });
      // Autosave can sync on every pause in typing; say it once, not each time.
      if (!syncToastShownRef.current) {
        syncToastShownRef.current = true;
        toast.success(
          syncedPosts === 1
            ? "Updated your availability post to match"
            : `Updated ${syncedPosts} availability posts to match`,
        );
      }
    }
  };

  /** What the last save failed with, for "Done" to say why. */
  const failure = useRef<unknown>(null);
  /** The check on what the form holds now, for whoever is answered later than they asked. */
  const check = useRef(validate);
  check.current = validate;

  const autosave = useAutosave({
    value: {
      name,
      username,
      avatar,
      avatarUrl,
      coverUrl,
      city,
      bio,
      birthday,
      graduatingClass,
      searchRadiusMi,
      sports,
      links,
      preferredSports,
    },
    validate,
    save: () =>
      persist().catch((error) => {
        failure.current = error;
        throw error;
      }),
  });

  const done = async () => {
    // Leaving with a refused or failed save would drop the edit without a word.
    const ok = await autosave.flush();
    if (!ok) {
      // A save that was under way is answered first, and the form may have changed by then.
      const refused = check.current();
      if (!refused && failure.current instanceof SaidRefusal) return;
      toast.error(
        refused
          ? `Not saved: ${refused}.`
          : userErrorMessage(
              failure.current,
              "Your changes couldn't be saved. Check your connection and try again.",
            ),
      );
      return;
    }
    void leave();
  };

  const goBack = () => {
    if (
      (autosave.status === "invalid" || autosave.status === "error") &&
      !window.confirm("Your latest changes haven't been saved. Leave without them?")
    ) {
      return;
    }
    void leave();
  };

  const reset = () => {
    setPreferredSports(DEFAULT_PREFS.preferredSports);
  };

  return (
    <div className="page-shell-content pt-6 pb-32">
      <div className="flex items-center justify-between gap-2 mb-5">
        <button
          type="button"
          onClick={goBack}
          aria-label="Back to profile"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-border bg-surface"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1 text-center">
          <h1 className="bar-title">Edit profile</h1>
          <SaveStatus {...autosave} variant="pill" className="mt-1" />
        </div>
        <button
          onClick={done}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-lime-gradient px-4 py-2 text-xs font-bold text-primary-foreground"
        >
          <Check className="h-3.5 w-3.5" /> Done
        </button>
      </div>

      <Section title="Basics">
        <ProfileBasicsFields
          userId={profileUser.id}
          value={{
            name,
            username,
            avatar,
            avatarUrl,
            coverUrl,
            city,
            bio,
            birthday,
            graduatingClass,
          }}
          birthdayError={birthdayError}
          birthdayLocked={birthdayLock?.locked === true}
          onChange={(patch) => {
            if ("name" in patch) setName(patch.name!);
            if ("username" in patch) setUsername(patch.username!);
            if ("avatar" in patch) setAvatar(patch.avatar!);
            if ("avatarUrl" in patch) setAvatarUrl(patch.avatarUrl);
            if ("coverUrl" in patch) setCoverUrl(patch.coverUrl);
            if ("city" in patch) setCity(patch.city!);
            if ("bio" in patch) setBio(patch.bio!);
            if ("birthday" in patch) {
              setBirthday(patch.birthday!);
              setBirthdayError(validateBirthday(patch.birthday!));
            }
            if ("graduatingClass" in patch) setGraduatingClass(patch.graduatingClass!);
          }}
        />
      </Section>

      <Section title="Location preference">
        <ProfileLocationFields
          showCity={false}
          value={{ city, searchRadiusMi }}
          onChange={(patch) => {
            if ("city" in patch) setCity(patch.city!);
            if ("searchRadiusMi" in patch) setSearchRadiusMi(patch.searchRadiusMi!);
          }}
        />
      </Section>

      <Section title="Sports">
        <SportPicker
          sports={sports}
          confirmRemoveWithDetails
          onChange={(next) => {
            setSports(next);
          }}
        />
        <div className="mt-5">
          <ProfileSportsFields
            sports={sports}
            hideAdd
            onChange={(next) => {
              setSports(next);
            }}
          />
        </div>
      </Section>

      <Section title="Profile links">
        <ProfileLinksFields
          links={links}
          onChange={(next) => {
            setLinks(next);
          }}
        />
      </Section>

      {showOrgs && (
        <Section
          title="My organizations"
          right={
            <div className="flex items-center gap-1.5">
              <Link
                to="/teams/create"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-bold hover:border-lime/40"
              >
                <Plus className="h-3 w-3" /> Team
              </Link>
              <Link
                to="/trainers/create"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-bold hover:border-lime/40"
              >
                <Plus className="h-3 w-3" /> Trainer
              </Link>
              <Link
                to="/orgs/create"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-bold hover:border-lime/40"
              >
                <Plus className="h-3 w-3" /> Gym
              </Link>
            </div>
          }
        >
          {(() => {
            const myGyms = allGyms.filter((g) => g.owner_id === profileUser.id);
            const isEmpty = myOrgs.length === 0 && myGyms.length === 0;
            if (isEmpty) {
              return (
                <div className="rounded-3xl border border-dashed border-border bg-surface/40 p-5 text-center">
                  <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-lime/15 text-lime mb-2">
                    <Users className="h-6 w-6" />
                  </div>
                  <div className="font-display text-base font-bold">
                    Start a team, trainer, or gym
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Post tryouts, run pickups, build your following.
                  </p>
                  <div className="mt-4 grid grid-cols-3 gap-2">
                    <Link
                      to="/teams/create"
                      className="rounded-2xl bg-lime-gradient py-2.5 text-xs font-bold text-primary-foreground glow-lime"
                    >
                      Team
                    </Link>
                    <Link
                      to="/trainers/create"
                      className="rounded-2xl border border-border bg-surface py-2.5 text-xs font-bold hover:border-lime/40"
                    >
                      Trainer
                    </Link>
                    <Link
                      to="/orgs/create"
                      className="rounded-2xl border border-border bg-surface py-2.5 text-xs font-bold hover:border-lime/40"
                    >
                      Gym
                    </Link>
                  </div>
                </div>
              );
            }
            return (
              <div className="space-y-3">
                {myOrgs.map((o, i) => (
                  <OrgCard key={o.id} org={o} index={i} />
                ))}
                {myGyms.map((g) => {
                  const img = g.cover_url || g.avatar_url || null;
                  const isImg =
                    typeof g.avatar === "string" && /^(https?:\/\/|\/|data:)/i.test(g.avatar);
                  return (
                    <Link
                      key={g.id}
                      to="/orgs/$orgId"
                      params={{ orgId: g.id }}
                      className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
                    >
                      <div className="relative grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-lime/15 text-lime">
                        {g.avatar_url ? (
                          <img
                            src={g.avatar_url}
                            alt=""
                            className="absolute inset-0 h-full w-full object-cover"
                          />
                        ) : isImg ? (
                          <img
                            src={g.avatar as string}
                            alt=""
                            className="absolute inset-0 h-full w-full object-cover"
                          />
                        ) : img ? (
                          <img
                            src={img}
                            alt=""
                            className="absolute inset-0 h-full w-full object-cover"
                          />
                        ) : (
                          <Dumbbell className="h-5 w-5" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <div className="font-semibold text-sm truncate">{g.name}</div>
                          <span className="rounded-full bg-lime/15 px-1.5 py-0.5 text-[10px] font-bold text-lime">
                            Gym
                          </span>
                        </div>
                        <div className="text-xs text-muted-foreground truncate">
                          @{g.handle}
                          {g.city ? ` · ${g.city}` : ""}
                        </div>
                      </div>
                      <div className="text-lime text-xs font-bold">→</div>
                    </Link>
                  );
                })}
              </div>
            );
          })()}
        </Section>
      )}

      <Section title="Reviews">
        <Link
          to="/reviews"
          className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
        >
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-lime/15 text-lime">
            <BarChart3 className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-sm">Reviews Hub</div>
            <div className="text-xs text-muted-foreground">
              Trust scores and AI insights across BallaCity
            </div>
          </div>
          <div className="text-lime text-xs font-bold">→</div>
        </Link>
      </Section>

      <Section title="Payments">
        <div className="space-y-2">
          <Link
            to="/host"
            className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
          >
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-lime/15 text-lime">
              <CreditCard className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-sm">Host dashboard</div>
              <div className="text-xs text-muted-foreground">
                Your games, unpaid players & payment reminders
              </div>
            </div>
            <div className="text-lime text-xs font-bold">→</div>
          </Link>
          <Link
            to="/payments"
            className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
          >
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-lime/15 text-lime">
              <CreditCard className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-sm">Payments</div>
              <div className="text-xs text-muted-foreground">
                Manage payout methods & verify player payments
              </div>
            </div>
            <div className="text-lime text-xs font-bold">→</div>
          </Link>
        </div>
      </Section>

      <Section title="Your plan">
        <Link
          to="/plans"
          className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
        >
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-lime/15 text-lime">
            <Trophy className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-sm">Your plan</div>
            <div className="text-xs text-muted-foreground">What your account includes</div>
          </div>
          <div className="text-lime text-xs font-bold">→</div>
        </Link>
      </Section>

      <Section title="Notifications">
        <Link
          to="/account/notifications"
          className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40 transition-colors"
        >
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-lime/15 text-lime">
            <span className="text-lg">🔔</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-sm">Notification settings</div>
            <div className="text-xs text-muted-foreground">Push & in-app alerts per type</div>
          </div>
          <div className="text-lime text-xs font-bold">→</div>
        </Link>
      </Section>

      <Section
        title="Feed preferences"
        right={
          <button onClick={reset} className="text-xs font-bold text-coral">
            Reset
          </button>
        }
      >
        <div className="text-xs text-muted-foreground mb-2">Preferred sports (empty = all)</div>
        <div className="flex flex-wrap gap-2 mb-4">
          {SPORTS.map((s) => {
            const active = preferredSports.includes(s.name);
            return (
              <button
                key={s.name}
                onClick={() => toggleSport(s.name)}
                className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold ${active ? "border-lime bg-lime text-primary-foreground" : "border-border bg-surface"}`}
              >
                <span>{s.emoji}</span>
                {s.name}
              </button>
            );
          })}
        </div>

        <p className="mt-3 text-xs text-muted-foreground">
          Price, distance and “my games” filters now live in the feed's filter sheet, where you can
          also save them as reusable views.
        </p>
      </Section>

      <div className="mt-6 flex items-center justify-between gap-3">
        <SaveStatus {...autosave} variant="pill" />
        <button
          onClick={done}
          className="rounded-full bg-lime-gradient px-6 py-3 text-sm font-bold text-primary-foreground"
        >
          Done
        </button>
      </div>
    </div>
  );
}

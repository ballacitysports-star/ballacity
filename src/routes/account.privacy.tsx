import { withRequireAuth } from "@/components/RequireAuth";
import { createFileRoute, Link } from "@tanstack/react-router";
import { isLegalReviewed } from "@/lib/legal-review";
import { BackHeader } from "@/components/layout/BackHeader";
import { Download, Eye, MapPin, MessageSquare, Sparkles, Trash2, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { useMyAgeCategory } from "@/lib/youth-features";
import { isMinorCategory } from "@/lib/age-policy";
import { pageHead } from "@/lib/seo";
import { Switch } from "@/components/ui/switch";
import { ErrorState } from "@/components/ui/error-state";
import {
  SettingsGroup,
  SettingsLinkRow,
  SettingsStaticRow,
} from "@/components/settings/SettingsRow";
import {
  CONTACT_SCOPE_OPTIONS,
  LOCATION_PRECISION_OPTIONS,
  PROFILE_VISIBILITY_OPTIONS,
  useMyPrivacy,
  type ContactScope,
  type LocationPrecision,
  type PrivacyPreferences,
  type ProfileVisibility,
} from "@/lib/privacy";
import {
  AVATAR_VISIBILITY_OPTIONS,
  DEFAULT_AVATAR_VISIBILITY,
  useAvatarVisibility,
  type AvatarVisibility,
} from "@/lib/avatar-privacy";
import { DeleteAccountButton } from "@/components/account/DeleteAccountButton";
import { userErrorMessage } from "@/lib/user-error";
import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { isManagedUser } from "@/lib/managed-children";
import { forgetVisibilityPick, recordVisibilityChoice } from "@/lib/profile-visibility";

export const Route = createFileRoute("/account/privacy")({
  head: () =>
    pageHead({
      path: "/account/privacy",
      title: "Privacy — BallaCity",
      description:
        "Control who can see your BallaCity profile, how precisely your location is shared, who can message or invite you, and delete your account.",
      noindex: true,
    }),
  component: withRequireAuth(PrivacySettingsPage),
});

function OptionList<T extends string>({
  value,
  options,
  onChange,
  disabled,
  name,
}: {
  value: T;
  options: Array<{ value: T; label: string; description?: string }>;
  onChange: (next: T) => void;
  disabled?: boolean;
  name: string;
}) {
  return (
    <div className="space-y-1.5" role="radiogroup" aria-label={name}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            className={`flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition ${
              active
                ? "border-primary bg-primary/10"
                : "border-border bg-surface hover:bg-surface-2"
            } disabled:opacity-60`}
          >
            <span
              className={`mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 ${
                active ? "border-primary bg-primary" : "border-muted-foreground"
              }`}
              aria-hidden
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{o.label}</span>
              {o.description && (
                <span className="mt-0.5 block text-xs text-muted-foreground">{o.description}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function PrivacySettingsPage() {
  const { prefs, isError, refetch, saving, update } = useMyPrivacy();
  const avatar = useAvatarVisibility();
  const { category } = useMyAgeCategory();
  const isMinor = isMinorCategory(category);
  const { user } = useAuth();
  // The members who have the quick Hide / Show on Me, told the same way as there: by the stored age group. The
  // database holds a younger member to "signed-in members" by that group, whatever the birthday (which `category`
  // follows) says by now; a pick of Everyone that it did not store must not be written down as made.
  const { status } = useMyChildStatus();
  const hasQuickShow = !!user && !isManagedUser(user) && status?.cohort === "adult";

  const save = async (patch: Partial<PrivacyPreferences>) => {
    const picked = patch.profile_visibility;
    // A pick of signed-in members takes back an earlier pick of Everyone at the tap, for any member and whatever
    // the save then does: Show on Me must not go back to Everyone after it. Only a note is taken away.
    if (picked === "members" && user) forgetVisibilityPick(user.id);
    try {
      await update(patch);
      // Kept in step with the quick Hide / Show on Me, for the members who have it: choosing "Only me" here is
      // remembered as hiding, and any other choice as the member's own pick of who should see them, which is what
      // Show on Me goes back to. Every visibility saved here is one the member tapped.
      if (picked && user && hasQuickShow) recordVisibilityChoice(user.id, picked);
      toast.success("Privacy settings saved");
    } catch (e) {
      toast.error(userErrorMessage(e, "Couldn't save your privacy settings. Please try again."));
    }
  };

  return (
    <div className="min-h-dvh bg-background pb-24">
      <BackHeader title="Privacy" fallbackTo="/settings" />

      <main className="page-shell-narrow pb-4">
        <p className="px-4 pt-4 text-xs text-muted-foreground">
          BallaCity never shares your live position or a street address. Availability locations are
          stored as an approximate area only.
        </p>

        {isMinor ? (
          <div className="mx-4 mt-3 rounded-xl border border-primary/40 bg-primary/10 p-3">
            <p className="text-xs font-medium">Extra protections are on for your account</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Because you&apos;re under 18, your profile stays visible to members only, your
              location is never shared more precisely than your city, and your birthday and contact
              details are never public.
            </p>
          </div>
        ) : null}

        {!prefs ? (
          // No answer yet, or a failed read: the controls wait, never showing (or saving) the defaults.
          isError ? (
            <ErrorState
              className="mx-4 mt-4 rounded-lg px-4 py-5"
              title="Couldn't load your privacy settings."
              description="It's usually temporary — try again in a moment."
              onRetry={() => void refetch()}
            />
          ) : (
            <p className="px-4 pt-6 page-subtitle">Loading…</p>
          )
        ) : null}

        {/* Rows that do not need the privacy read show either way (the photo has its own read). */}
        <SettingsGroup title="Profile visibility">
          {prefs ? (
            <>
              <SettingsStaticRow icon={Eye} label="Who can see your profile" />
              <SettingsStaticRow>
                <OptionList
                  name="Profile visibility"
                  value={prefs.profile_visibility}
                  options={PROFILE_VISIBILITY_OPTIONS}
                  disabled={saving}
                  onChange={(v: ProfileVisibility) => save({ profile_visibility: v })}
                />
              </SettingsStaticRow>
            </>
          ) : null}
          <SettingsStaticRow label="Profile photo">
            <div />
          </SettingsStaticRow>
          <SettingsStaticRow>
            <OptionList
              name="Photo visibility"
              value={avatar.value ?? DEFAULT_AVATAR_VISIBILITY}
              options={AVATAR_VISIBILITY_OPTIONS}
              disabled={avatar.saving}
              onChange={(v: AvatarVisibility) => {
                avatar
                  .update(v)
                  .then(() => toast.success("Photo visibility saved"))
                  .catch((e) =>
                    toast.error(
                      userErrorMessage(e, "Couldn't save who can see this. Please try again."),
                    ),
                  );
              }}
            />
          </SettingsStaticRow>
          {prefs ? (
            <>
              <SettingsStaticRow
                label="Show sports & skill levels"
                description="Hide the sports and levels shown on your public player card."
                trailing={
                  <Switch
                    checked={prefs.show_sports}
                    disabled={saving}
                    onCheckedChange={(v) => save({ show_sports: v })}
                    aria-label="Show sports and skill levels"
                  />
                }
              />
              <SettingsStaticRow
                label="Show games played"
                description="Hide your game history and participation stats from other players."
                trailing={
                  <Switch
                    checked={prefs.show_games_played}
                    disabled={saving}
                    onCheckedChange={(v) => save({ show_games_played: v })}
                    aria-label="Show games played"
                  />
                }
              />
              <SettingsStaticRow
                label="Show online status"
                description="Let other members see when you were last active. Turn this off and your activity stays private — you can still message and join games."
                trailing={
                  <Switch
                    checked={prefs.show_online_status}
                    disabled={saving}
                    onCheckedChange={(v) => save({ show_online_status: v })}
                    aria-label="Show online status"
                  />
                }
              />
            </>
          ) : null}
        </SettingsGroup>

        <SettingsGroup title="Followers">
          {prefs ? (
            <SettingsStaticRow
              icon={UserCheck}
              label="Private account"
              description={
                isMinor
                  ? "Always on under 18. Followers need approval."
                  : "Approve each person who follows you."
              }
              trailing={
                <Switch
                  checked={isMinor || prefs.require_follow_approval}
                  disabled={saving || isMinor}
                  onCheckedChange={(v) => save({ require_follow_approval: v })}
                  aria-label="Private account"
                />
              }
            />
          ) : null}
          <SettingsLinkRow
            to="/account/follow-requests"
            label="Followers and requests"
            description={
              isMinor
                ? "A parent or guardian reviews follow requests."
                : "Approve requests and remove followers."
            }
          />
        </SettingsGroup>

        {prefs ? (
          <>
            <SettingsGroup title="Location">
              <SettingsStaticRow icon={MapPin} label="How your location is shared" />
              <SettingsStaticRow>
                <OptionList
                  name="Location precision"
                  value={prefs.location_precision}
                  options={LOCATION_PRECISION_OPTIONS}
                  disabled={saving}
                  onChange={(v: LocationPrecision) => save({ location_precision: v })}
                />
              </SettingsStaticRow>
              <SettingsStaticRow>
                <p className="text-xs text-muted-foreground">
                  Your device location is used on your device to find nearby games and is never
                  stored as a live position. Changing this setting applies the next time you save an
                  availability post.
                </p>
              </SettingsStaticRow>
            </SettingsGroup>

            <SettingsGroup title="Messages & invitations">
              <SettingsStaticRow icon={MessageSquare} label="Who can message you" />
              <SettingsStaticRow>
                <OptionList
                  name="Who can message you"
                  value={prefs.allow_messages}
                  options={CONTACT_SCOPE_OPTIONS}
                  disabled={saving}
                  onChange={(v: ContactScope) => save({ allow_messages: v })}
                />
              </SettingsStaticRow>
              <SettingsStaticRow label="Who can invite you to games">
                <div />
              </SettingsStaticRow>
              <SettingsStaticRow>
                <OptionList
                  name="Who can invite you to games"
                  value={prefs.allow_invites}
                  options={CONTACT_SCOPE_OPTIONS}
                  disabled={saving}
                  onChange={(v: ContactScope) => save({ allow_invites: v })}
                />
              </SettingsStaticRow>
              <SettingsStaticRow
                label="Hosts you've played with can invite you again"
                description="Hosts of games you played in during the last 90 days can invite you without an availability post. Who can invite you at all still follows the setting above."
                trailing={
                  <Switch
                    checked={prefs.allow_regular_invites}
                    disabled={saving}
                    onCheckedChange={(v) => save({ allow_regular_invites: v })}
                    aria-label="Hosts you've played with can invite you again"
                  />
                }
              />
            </SettingsGroup>
          </>
        ) : null}

        <SettingsGroup title="Communications & AI">
          {prefs ? (
            <>
              <SettingsStaticRow
                label="Marketing communications"
                description="Occasional product news and tips. Game and message alerts are unaffected."
                trailing={
                  <Switch
                    checked={prefs.marketing_emails}
                    disabled={saving}
                    onCheckedChange={(v) => save({ marketing_emails: v })}
                    aria-label="Marketing communications"
                  />
                }
              />
              <SettingsStaticRow
                icon={Sparkles}
                label="AI video & highlight processing"
                description="Allow BallaCity to analyze your uploaded clips to generate titles, captions and coaching notes."
                trailing={
                  <Switch
                    checked={prefs.ai_processing}
                    disabled={saving}
                    onCheckedChange={(v) => save({ ai_processing: v })}
                    aria-label="AI video processing"
                  />
                }
              />
            </>
          ) : null}
          <SettingsStaticRow>
            <p className="text-xs text-muted-foreground">
              See exactly what AI does with your clips, what is kept, and delete AI results or
              videos in{" "}
              <Link to="/account/ai-privacy" className="font-semibold text-lime underline">
                AI &amp; Video Privacy
              </Link>
              .
            </p>
          </SettingsStaticRow>
        </SettingsGroup>

        <SettingsGroup title="Your data">
          <SettingsLinkRow
            icon={Download}
            label="Download my data"
            description="Get a copy of your profile, games, availability and activity, and see how long we keep each kind of data."
            to="/account/data"
          />
          <SettingsStaticRow>
            <div className="space-y-2 text-xs text-muted-foreground">
              <p>
                <span className="font-semibold text-foreground">Deleted:</span> your profile,
                photos, bio, birthday, availability, highlight reels, messages, comments, reactions,
                follows, and every sign-in method.
              </p>
              <p>
                <span className="font-semibold text-foreground">Anonymized:</span> content other
                people still depend on — such as games you hosted for others — is stripped of your
                name and photo.
              </p>
              <p>
                <span className="font-semibold text-foreground">Retained:</span> safety records
                (reports and blocks filed about your account) and required security logs.
              </p>
              {isLegalReviewed("retention") ? null : (
                <p className="micro-label">
                  Legal review required — retention periods are placeholders.
                </p>
              )}
            </div>
          </SettingsStaticRow>
          <DeleteAccountButton />
          <SettingsStaticRow>
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              Deleting your account is permanent and cannot be undone.
            </p>
          </SettingsStaticRow>
        </SettingsGroup>
      </main>
    </div>
  );
}

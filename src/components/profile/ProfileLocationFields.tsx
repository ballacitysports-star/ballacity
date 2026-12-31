import { LocationAutocomplete } from "@/components/LocationAutocomplete";
import { Field } from "@/components/profile/ProfileFormPrimitives";
import { useDistanceUnit, useFeedPrefs } from "@/lib/user-prefs-store";
import { useUserLocation } from "@/lib/geo";
import { DistanceSlider } from "@/components/DistanceSlider";
import {
  POST_TRAVEL_MI,
  chosenDistanceMi,
  distanceLimitMi,
  distanceToSave,
  formatDistance,
} from "@/lib/distance";

export type ProfileLocationValue = {
  /** City name, same field as the basics city. */
  city: string;
  /** How far away games may be, in miles, as it is on the profile: MAX_DISTANCE_MI for any distance, null for none. */
  searchRadiusMi: number | null;
};

/**
 * Where a member plays: their city, and how far away games may be. Rendered by both setup and Edit profile (which has
 * its city among the basics) so the two can never drift. Saving a distance picked here sets Home's own filter as well.
 */
export function ProfileLocationFields({
  value,
  onChange,
  showCity = true,
  travels,
}: {
  value: ProfileLocationValue;
  onChange: (patch: Partial<ProfileLocationValue>) => void;
  showCity?: boolean;
  /** The distance is one the profile had already. Home's filter can be another by now, so it is not said to be that. */
  travels: boolean;
}) {
  const unit = useDistanceUnit();
  const { maxDistanceMi } = useFeedPrefs();
  const { origin } = useUserLocation();
  const chosenMi = chosenDistanceMi(value.searchRadiusMi);
  const saysTravel = travels && chosenMi != null;

  return (
    <>
      {showCity && (
        <Field label="City">
          <LocationAutocomplete
            value={value.city}
            onChange={(v) => onChange({ city: v })}
            placeholder="City, e.g. Brooklyn"
            ariaLabel="City"
            mode="city"
            bias={origin?.coords ?? null}
            showCurrentButton={false}
          />
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            Your city goes on your profile. Your exact location doesn&apos;t.
          </p>
        </Field>
      )}

      <Field label="Distance">
        <DistanceSlider
          // Until the member chooses one, it stands where Home's own filter does.
          valueMi={chosenMi ?? maxDistanceMi}
          onChange={(mi) => onChange({ searchRadiusMi: distanceToSave(mi) })}
          unit={unit}
          within={saysTravel ? "You'll travel up to" : "Show games within"}
          any={saysTravel ? "You'll travel any distance" : "Show games at any distance"}
        />
        <p className="mt-2 text-[13px] text-muted-foreground">
          {chosenMi == null
            ? "Pick a distance, and your profile and posts show it as how far you'll travel."
            : distanceLimitMi(chosenMi) == null
              ? `Your profile says you'll travel any distance. New posts say up to ${formatDistance(POST_TRAVEL_MI, unit)}.`
              : saysTravel
                ? "Your profile and your posts show it. Changing it here changes the distance on Home too."
                : "Your profile and your posts show it as how far you'll travel."}
        </p>
      </Field>
    </>
  );
}

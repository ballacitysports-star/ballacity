import { LocationAutocomplete } from "@/components/LocationAutocomplete";
import { Field } from "@/components/profile/ProfileFormPrimitives";
import { useDistanceUnit } from "@/lib/user-prefs-store";
import { useUserLocation } from "@/lib/geo";
import { DistanceSlider } from "@/components/DistanceSlider";
import { MAX_DISTANCE_MI, clampDistanceMi } from "@/lib/distance";

export type ProfileLocationValue = {
  /** City name, same field as the basics city. */
  city: string;
  /** How far away games may be, in miles: MAX_DISTANCE_MI for any distance, null when it was never set. */
  searchRadiusMi: number | null;
};

/**
 * Where a member plays: their city, and how far away games may be. Rendered by both setup and Edit profile (which has
 * its city among the basics) so the two can never drift.
 */
export function ProfileLocationFields({
  value,
  onChange,
  showCity = true,
}: {
  value: ProfileLocationValue;
  onChange: (patch: Partial<ProfileLocationValue>) => void;
  showCity?: boolean;
}) {
  const unit = useDistanceUnit();
  const { origin } = useUserLocation();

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
          valueMi={value.searchRadiusMi}
          onChange={(mi) =>
            onChange({
              searchRadiusMi: mi == null ? MAX_DISTANCE_MI : clampDistanceMi(Math.round(mi)),
            })
          }
          unit={unit}
          within="Show games within"
          any="Show games at any distance"
        />
        <p className="mt-2 text-[13px] text-muted-foreground">
          Your profile and your posts show it as how far you&apos;ll travel.
        </p>
      </Field>
    </>
  );
}

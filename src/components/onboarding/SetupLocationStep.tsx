import { useState } from "react";
import { Check, Navigation } from "lucide-react";
import {
  ProfileLocationFields,
  type ProfileLocationValue,
} from "@/components/profile/ProfileLocationFields";
import { locationProblem, useUserLocation, type LatLng } from "@/lib/geo";
import { cn } from "@/lib/utils";

/**
 * Setup's "Where do you play?": the position Home measures from, the city on the profile, and how far away games may
 * be. "Use my location" answers the first, and for an adult the second with it.
 */
export function SetupLocationStep({
  value,
  onChange,
  travels,
  findCity,
}: {
  value: ProfileLocationValue;
  onChange: (patch: Partial<ProfileLocationValue>) => void;
  /** See ProfileLocationFields. */
  travels: boolean;
  /**
   * Looks up the city the device is in, and fills it in. Called with the press itself, so that the wizard can wait for
   * both answers. Left out where nothing may be filled in for the member.
   */
  findCity?: (position: Promise<LatLng | null>) => Promise<unknown>;
}) {
  const { coords, status, error, label, request } = useUserLocation();
  const [asked, setAsked] = useState(false);
  const [finding, setFinding] = useState(false);
  const locating = status === "prompting";
  const problem = asked && !locating ? locationProblem(error, "add your city below") : null;

  const share = async () => {
    setAsked(true);
    const position = request().then((now) => (now.status === "granted" ? now.coords : null));
    if (!findCity || value.city.trim()) return;
    // Without a name for the place the city is there to type; distances do not need it.
    setFinding(true);
    await findCity(position);
    setFinding(false);
  };

  return (
    <>
      <div
        className={cn(
          "flex items-center",
          coords && "justify-between gap-2 rounded-2xl border border-border bg-surface pr-1 pl-3.5",
        )}
      >
        <p
          role="status"
          className={
            coords ? "flex min-w-0 items-center gap-2 py-2 text-sm font-semibold" : "sr-only"
          }
        >
          {coords && (
            <>
              <Check className="h-4 w-4 shrink-0 text-lime" aria-hidden />
              {finding && !locating
                ? "Finding your city…"
                : label
                  ? `Measuring from ${label}`
                  : "Location shared"}
            </>
          )}
        </p>
        <button
          type="button"
          onClick={share}
          disabled={locating || finding}
          className={cn(
            "inline-flex min-h-11 items-center justify-center gap-2 disabled:opacity-60",
            coords
              ? "shrink-0 rounded-full px-3 text-[13px] font-bold text-lime"
              : "w-full rounded-full border border-lime bg-lime/10 px-4 text-sm font-bold text-lime",
          )}
        >
          {!coords && <Navigation className="h-4 w-4" aria-hidden />}
          {locating ? "Locating…" : coords && !label ? "Update" : "Use my location"}
        </button>
      </div>
      {problem && (
        <p role="alert" className="mt-2 text-[13px] text-destructive">
          {problem}
        </p>
      )}

      <div className="mt-5">
        <ProfileLocationFields value={value} onChange={onChange} travels={travels} />
      </div>
    </>
  );
}

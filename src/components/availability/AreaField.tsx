import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Navigation } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cityAt } from "@/lib/area-point";
import { locationProblem, useUserLocation } from "@/lib/geo";

/** "Where can you play?" on a post: in the "I'm available" sheet and in the full form (use-posting-area.ts). */
export function AreaField({
  value,
  onChange,
  hidden,
  cityOnly = false,
  required,
  becomesCity,
  reading = false,
  unread = false,
  refusals,
  labelClassName,
}: {
  value: string;
  onChange: (area: string) => void;
  /** Their location is set to Hidden: a post of theirs has no area. */
  hidden: boolean;
  /** It is set to City only: a post of theirs shows its area, but is not found by distance. */
  cityOnly?: boolean;
  /** Whether a post waits for it. Where it does not, nothing here urges a member to say where they are. */
  required: boolean;
  /** This area will be saved as the city on their profile. */
  becomesCity: boolean;
  /** The profile's area is on its way. */
  reading?: boolean;
  /** It could not be read, so an empty field does not mean that the profile has none. */
  unread?: boolean;
  /** How many times posting was refused for want of an area: each one says so afresh, until there is one. */
  refusals: number;
  labelClassName: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const { request } = useUserLocation();
  const [finding, setFinding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!refusals || !input.current) return;
    input.current.focus({ preventScroll: true });
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    input.current.scrollIntoView?.({ block: "center", behavior: calm ? "auto" : "smooth" });
  }, [refusals]);

  const privacySettings = (
    <Link
      to="/account/privacy"
      className="font-semibold text-foreground underline underline-offset-2"
    >
      Privacy settings
    </Link>
  );

  if (hidden) {
    return (
      <div>
        <p className={labelClassName}>Where can you play?</p>
        <p className="text-[13px] text-muted-foreground">
          Your location is hidden, so your post has no area and hosts can&apos;t find it by
          distance. {privacySettings}
        </p>
      </div>
    );
  }

  const fillFromHere = async () => {
    const before = input.current?.value;
    setFinding(true);
    setProblem(null);
    const { coords, status, error } = await request();
    const city = coords && status === "granted" ? await cityAt(coords) : null;
    setFinding(false);
    // What was typed in the meantime stays.
    if (input.current?.value !== before) return;
    if (city) onChange(city);
    else
      setProblem(
        locationProblem(error, "type your city") ??
          "Couldn't tell which city you're in. Type it instead.",
      );
  };

  const missing = required && refusals > 0 && !value.trim();
  const note = () => {
    if (reading) return "Getting your area from your profile…";
    const optional = "Optional. It is shown on your post.";
    if (value.trim()) {
      if (!required) return optional;
      return becomesCity ? "We'll save this as the city on your profile." : null;
    }
    const why = unread ? "Couldn't get your area from your profile. " : "";
    if (!required) return why + optional;
    const goal = cityOnly ? "players know where you play" : "players nearby can find you";
    return `${why}Add ${unread ? "it here" : "your area"} so ${goal}.`;
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className={labelClassName}>
          Where can you play?
        </label>
        {required && (
          <button
            type="button"
            onClick={fillFromHere}
            disabled={finding}
            className="-mt-3 inline-flex min-h-11 shrink-0 items-center gap-1 text-[13px] font-semibold text-lime disabled:opacity-60"
          >
            <Navigation className="h-3.5 w-3.5" aria-hidden />
            {finding ? "Locating…" : "Use my location"}
          </button>
        )}
      </div>
      <Input
        ref={input}
        id={id}
        value={value}
        onChange={(e) => {
          setProblem(null);
          onChange(e.target.value);
        }}
        placeholder="City, e.g. Brooklyn"
        maxLength={120}
        aria-invalid={missing || undefined}
        aria-describedby={`${id}-note`}
        className={missing ? "border-destructive" : undefined}
      />
      <div id={`${id}-note`} className="mt-1 text-[13px] text-muted-foreground">
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        {missing ? (
          <p key={refusals} role="alert" className="font-semibold text-destructive">
            {unread && "Couldn't get your area from your profile. "}
            Where can you play? Add a city or neighborhood.
          </p>
        ) : (
          <p role={reading ? "status" : undefined}>{note()}</p>
        )}
      </div>
      {cityOnly && (
        <p className="mt-1 text-[13px] text-muted-foreground">
          Your location is set to city only, so hosts can&apos;t find your post by distance.{" "}
          {privacySettings}
        </p>
      )}
    </div>
  );
}

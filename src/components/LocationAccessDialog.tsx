import { useRef, useState, type FormEvent, type RefObject } from "react";
import { MapPin, Navigation } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { LocationAutocomplete } from "@/components/LocationAutocomplete";
import { areaName, knownAreaPoint } from "@/lib/area-point";
import { locationProblem, sameViewer, useUserLocation, type LatLng } from "@/lib/geo";
import { geocodeAddress } from "@/lib/geocode.functions";
import { errorText, userErrorMessage } from "@/lib/user-error";

const NOT_ANSWERED =
  "Couldn't look that place up right now. Try again, or use your current location.";

/** Only an answer of "No location found" (geocodeAddress) is about the words that were typed. */
function lookupProblem(error: unknown): string {
  const text = errorText(error) ?? "";
  if (text === "No location found")
    return "Couldn't find that place. Check the spelling, or try another.";
  // A visitor: only members can have a place looked up.
  if (/^Unauthorized: No authorization header/.test(text))
    return "Sign in to use that place, or use your current location.";
  return userErrorMessage(error, NOT_ANSWERED);
}

/**
 * Where distances are measured from, and the one place to change it: this device's position, or a place typed or
 * picked. Opened by "Set location" and "Change" on Home and the Discover pages, and on a card when the browser won't
 * give us a position (blocked, embedded preview, unsupported): then it says why.
 */
export function LocationAccessDialog({
  open,
  onOpenChange,
  returnTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * What the focus goes back to: the button that opens the dialog, or what stands in its place once there is a place.
   * Radix returns it to a dialog's own trigger only, and this one has none: a screen reader would start again at the
   * top of the page.
   */
  returnTo: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-md"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnTo.current?.focus({ preventScroll: true });
        }}
      >
        <LocationChoices onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function LocationChoices({ onDone }: { onDone: () => void }) {
  const { origin, status, error, request, setManual } = useUserLocation();
  const geocode = useServerFn(geocodeAddress);
  const [text, setText] = useState("");
  const [finding, setFinding] = useState(false);
  /** The suggestion being looked up: its short name, "Brooklyn" for "Brooklyn, NY, USA", and who picked it. */
  const picked = useRef<{ name: string; stillHere: () => boolean } | null>(null);

  const fromDevice = async () => {
    const stillHere = sameViewer();
    const snap = await request();
    if (!stillHere()) return;
    if (snap.coords && snap.status === "granted") {
      toast.success("Measuring distances from where you are");
      onDone();
    } else {
      toast.error("Your browser didn't share a location. Enter a place below instead.");
    }
  };

  const fromPlace = (coords: LatLng, name: string) => {
    setManual({ lat: coords.lat, lng: coords.lng }, name);
    toast.success(`Measuring distances from ${name}`);
    onDone();
  };

  // The text as it was typed: suggestions do not always come, and nobody has to pick one.
  const fromText = async (e: FormEvent) => {
    e.preventDefault();
    // The dialog is drawn in a portal, but React hands its events on to the form or card it was opened from.
    e.stopPropagation();
    const place = text.trim();
    if (place.length < 2 || finding) return;
    setFinding(true);
    const stillHere = sameViewer();
    try {
      const at = knownAreaPoint(place) ?? (await geocode({ data: { address: place } }));
      if (stillHere()) fromPlace(at, areaName(place));
    } catch (error) {
      if (stillHere()) toast.error(lookupProblem(error));
    } finally {
      setFinding(false);
    }
  };

  const why =
    locationProblem(error, "enter a place below") ??
    (origin
      ? `Distances are measured from ${origin.label ?? "where you are"}.`
      : "Share your location, or enter a place, to see how far away each game is.");

  return (
    <>
      <DialogHeader>
        <DialogTitle>{origin ? "Change your location" : "Set your location"}</DialogTitle>
        <DialogDescription>{why}</DialogDescription>
      </DialogHeader>

      <Button
        onClick={fromDevice}
        disabled={status === "prompting"}
        className="h-11 rounded-full bg-lime-gradient text-primary-foreground"
      >
        <Navigation className="mr-1 h-4 w-4" />
        {status === "prompting" ? "Locating…" : "Use my current location"}
      </Button>

      <form onSubmit={fromText} className="mt-1 space-y-2">
        <p className="section-eyebrow text-muted-foreground">Or enter a place</p>
        <LocationAutocomplete
          value={text}
          onChange={setText}
          mode="city"
          bias={origin?.coords ?? null}
          showCurrentButton={false}
          ariaLabel="City, neighborhood or venue"
          placeholder="City or neighborhood, e.g. Brooklyn"
          onPick={(v, _placeId, geo) => {
            if (!geo) picked.current = { name: areaName(v), stillHere: sameViewer() };
            else if (picked.current?.stillHere() ?? true)
              fromPlace(geo, picked.current?.name || areaName(v));
          }}
          onPickFailed={() => toast.error(NOT_ANSWERED)}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={finding || text.trim().length < 2}
          className="h-11 w-full rounded-full"
        >
          {finding ? "Finding it…" : "Use this place"}
        </Button>
        <p className="flex items-start gap-1 text-[11px] text-muted-foreground">
          <MapPin className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            Used to measure distances and to find players and games near you. It isn't shown to
            anyone. Change it any time.
          </span>
        </p>
      </form>
    </>
  );
}

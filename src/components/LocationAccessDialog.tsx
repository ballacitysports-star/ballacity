import { useRef, useState, type FormEvent } from "react";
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
import { locationProblem, useUserLocation, type LatLng } from "@/lib/geo";
import { geocodeAddress } from "@/lib/geocode.functions";

const NOT_FOUND = "Couldn't find that place. Check the spelling, or try another.";

/**
 * Where distances are measured from, and the one place to change it: this device's position, or a place typed or
 * picked. Opened by "Set location" and "Change" on Home and the Discover pages, and on a card when the browser won't
 * give us a position (blocked, embedded preview, unsupported): then it says why.
 */
export function LocationAccessDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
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
  /** The short name of the suggestion being looked up, "Brooklyn" for "Brooklyn, NY, USA". */
  const picked = useRef("");

  const fromDevice = async () => {
    const snap = await request();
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
    try {
      fromPlace(
        knownAreaPoint(place) ?? (await geocode({ data: { address: place } })),
        areaName(place),
      );
    } catch {
      toast.error(NOT_FOUND);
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
            if (geo) fromPlace(geo, picked.current || areaName(v));
            else picked.current = areaName(v);
          }}
          onPickFailed={() => toast.error(NOT_FOUND)}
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

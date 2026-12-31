import { useRef, useState } from "react";
import { LocationAccessDialog } from "@/components/LocationAccessDialog";
import { useUserLocation } from "@/lib/geo";

/** Ends a line that says where distances are measured from: opens the dialog that changes it. */
export function PlaceButton() {
  const { origin } = useUserLocation();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      {/* 44 px to tap, in a line that stays as high as its text. */}
      <button
        ref={button}
        type="button"
        onClick={() => setOpen(true)}
        aria-label={origin ? "Change location" : undefined}
        className="-my-3 inline-flex min-h-11 items-center font-semibold text-lime"
      >
        {origin ? "Change" : "Set location"}
      </button>
      <LocationAccessDialog open={open} onOpenChange={setOpen} returnTo={button} />
    </>
  );
}

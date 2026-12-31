import { useState } from "react";
import { CalendarPlus } from "lucide-react";
import {
  downloadIcs,
  googleCalendarUrl,
  outlookCalendarUrl,
  type CalendarEvent,
} from "@/lib/datetime";

/** Add-to-calendar menu (Apple/Outlook/Google) built on the shared .ics logic. The button and each choice are 44px tap targets. */
export function AddToCalendarButton({
  event,
  className = "",
  align = "right",
}: {
  event: CalendarEvent;
  className?: string;
  /** The side of the button the menu lines up with: "left" where the button stands at the left of the screen. */
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const slug = event.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border px-4 text-[12px] font-semibold text-muted-foreground hover:border-lime/60 ${className}`}
      >
        <CalendarPlus className="size-3.5" />
        Add to calendar
      </button>
      {open && (
        <div
          className={`absolute z-30 mt-1 w-44 overflow-hidden rounded-2xl border border-border bg-surface shadow-lg ${align === "left" ? "left-0" : "right-0"}`}
        >
          <a
            href={googleCalendarUrl(event)}
            target="_blank"
            rel="noreferrer"
            onClick={() => setOpen(false)}
            className="flex min-h-11 items-center px-3 py-2.5 text-sm hover:bg-background"
          >
            Google Calendar
          </a>
          <a
            href={outlookCalendarUrl(event)}
            target="_blank"
            rel="noreferrer"
            onClick={() => setOpen(false)}
            className="flex min-h-11 items-center px-3 py-2.5 text-sm hover:bg-background"
          >
            Outlook
          </a>
          <button
            type="button"
            onClick={() => {
              downloadIcs(event, `${slug || "event"}.ics`);
              setOpen(false);
            }}
            className="flex min-h-11 w-full items-center px-3 py-2.5 text-left text-sm hover:bg-background"
          >
            Apple / .ics file
          </button>
        </div>
      )}
    </div>
  );
}

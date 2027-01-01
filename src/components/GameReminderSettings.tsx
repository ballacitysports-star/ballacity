import { useEffect, useRef, useState } from "react";
import { BellRing } from "lucide-react";
import { toast } from "sonner";
import { REMINDER_PRESETS } from "@/lib/datetime";
import { reminderLeadLabel, reminderTimesLine } from "@/lib/reminder-copy";
import {
  DEFAULT_GAME_REMINDER_OFFSETS,
  readMyGameReminders,
  remindersAhead,
  saveMyGameReminderOffsets,
} from "@/lib/game-reminders";

const PRESETS = REMINDER_PRESETS.map((p) => p.min);

/**
 * When a player with a place is reminded of the game: the times in words, and under "Change" the choices. Only times
 * still ahead are offered. "1 day before" used to be on, and promised, for a game a few hours away.
 *
 * Render it once the player's place is certain (see GameSummary's caller), not while a join is still on its way.
 */
export function GameReminderSettings({
  game,
  now,
}: {
  game: { id: string; date: string; allDay?: boolean | null };
  /** The page's own clock, so a time that passes while the page is open goes from the choices. */
  now: number;
}) {
  const { id, date } = game;
  const [saved, setSaved] = useState<number[] | "loading" | "failed">("loading");
  const [reads, setReads] = useState(0);
  const [open, setOpen] = useState(false);
  // One save at a time, in the order of the taps.
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const newest = useRef<number[] | null>(null);

  useEffect(() => {
    let live = true;
    const load = async (): Promise<number[] | "failed"> => {
      const found = await readMyGameReminders(id);
      if (found.kind === "failed") return "failed";
      if (found.kind === "saved") return found.offsets;
      // No choice yet: the host added them, or nothing was ahead when they joined and the game has moved since.
      const defaults = remindersAhead({ date }, DEFAULT_GAME_REMINDER_OFFSETS);
      if (defaults.length === 0) return [];
      const kept = await saveMyGameReminderOffsets(id, defaults, { keepExisting: true });
      return kept ? defaults : "failed";
    };
    load()
      .catch(() => "failed" as const)
      .then((offsets) => {
        if (live) setSaved(offsets);
      });
    return () => {
      live = false;
    };
  }, [id, date, reads]);

  if (saved === "loading" || !(new Date(date).getTime() > now)) return null;

  if (saved === "failed") {
    return (
      <Row text="Couldn't load your reminders.">
        <button
          type="button"
          onClick={() => setReads((n) => n + 1)}
          className="min-h-11 shrink-0 text-[13px] font-semibold text-lime"
        >
          Try again
        </button>
      </Row>
    );
  }

  const ahead = remindersAhead(game, saved, now);
  const choices = remindersAhead(game, [...PRESETS, ...saved], now);
  if (choices.length === 0) return <Row text="Starts soon, no reminder needed." />;

  const toggle = (min: number) => {
    const next = ahead.includes(min) ? ahead.filter((m) => m !== min) : [...ahead, min];
    newest.current = next;
    setSaved(next);
    saves.current = saves.current
      .then(() => saveMyGameReminderOffsets(id, next))
      .catch(() => false)
      .then((ok) => {
        if (ok) return;
        toast.error("Couldn't save your reminders.");
        // Back to what is stored, unless a later tap is still on its way.
        if (newest.current === next) setReads((n) => n + 1);
      });
  };

  return (
    <div>
      <Row text={ahead.length > 0 ? reminderTimesLine(game, ahead) : "No reminders for this game."}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={open ? "Done changing reminders" : "Change reminders"}
          className="min-h-11 shrink-0 text-[13px] font-semibold text-lime"
        >
          {open ? "Done" : "Change"}
        </button>
      </Row>
      {open && (
        <div role="group" aria-label="Remind me before it starts" className="flex flex-wrap gap-2">
          {choices.map((min) => {
            const on = ahead.includes(min);
            return (
              <button
                type="button"
                key={min}
                onClick={() => toggle(min)}
                aria-pressed={on}
                className={`min-h-11 rounded-full border px-3 text-[13px] font-semibold transition-colors ${
                  on
                    ? "border-lime bg-lime/10 text-lime"
                    : "border-border bg-background text-muted-foreground"
                }`}
              >
                {reminderLeadLabel(min)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Row({ text, children }: { text: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-3" data-testid="game-reminders">
      <BellRing className="h-4 w-4 shrink-0 text-lime" aria-hidden />
      <p className="min-w-0 flex-1 text-[13px] leading-snug">{text}</p>
      {children}
    </div>
  );
}

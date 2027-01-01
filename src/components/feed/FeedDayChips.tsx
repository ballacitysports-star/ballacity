import { CHIP, CHIP_ON } from "@/components/SportChips";
import { FEED_DAYS, type FeedDay } from "@/lib/feed-day";

/** Any day · Today · Tomorrow · This weekend. One at a time; a tap on the day that is on goes back to Any day. */
export function FeedDayChips({
  value,
  onChange,
}: {
  value: FeedDay | null;
  onChange: (day: FeedDay | null) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Which day"
      className="flex snap-x gap-2 overflow-x-auto scrollbar-hide bleed-x-gutter pb-1"
    >
      {FEED_DAYS.map((d) => {
        const on = value === d.value;
        return (
          <button
            key={d.label}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? null : d.value)}
            className={`${CHIP} ${
              on ? CHIP_ON : "border-border bg-surface text-foreground hover:border-lime/40"
            }`}
          >
            {d.label}
          </button>
        );
      })}
    </div>
  );
}

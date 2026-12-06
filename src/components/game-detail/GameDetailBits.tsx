import { useId } from "react";
import { formatGameEnds } from "@/lib/format";
import { gameEndsAt } from "@/lib/game-time";
import type { Game } from "@/lib/sample-data";

/**
 * A form field under a small heading. The heading is a <label> for the one control inside it. Pass `group` for a set of
 * controls (switches, a list of choices, notes between them): a <label> hands a tap on its text to the first control
 * inside, so tapping a note or the heading flipped a switch the host never touched. A group is a <div role="group">
 * named by the heading.
 */
export function Field({
  label,
  children,
  group = false,
}: {
  label: string;
  children: React.ReactNode;
  group?: boolean;
}) {
  const headingId = useId();
  if (group) {
    return (
      <div role="group" aria-labelledby={headingId} className="block">
        <div id={headingId} className="micro-label text-muted-foreground mb-1">
          {label}
        </div>
        {children}
      </div>
    );
  }
  return (
    <label className="block">
      <div className="micro-label text-muted-foreground mb-1">{label}</div>
      {children}
    </label>
  );
}

/** End date + time for the meta grid; falls back to the raw length text. */
export function formatEndsAt(
  game: Pick<Game, "date" | "duration" | "allDay"> & { endsAt?: string | null },
): string {
  const end = gameEndsAt(game);
  return formatGameEnds({
    date: game.date,
    allDay: game.allDay,
    duration: game.duration,
    endsAt: Number.isFinite(end) ? new Date(end).toISOString() : null,
  });
}

export function Meta({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border bg-surface p-3">
      <div className="flex items-center gap-1.5 micro-label text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-0.5 font-semibold text-sm">{value}</div>
    </div>
  );
}

const hostIdFor = (username: string) => `host-${username.replace(/^@/, "").toLowerCase()}`;
/** Real hosts are reviewed by auth user id; sample games keep the demo id. */
export const hostReviewId = (game?: { hostUserId?: string; host: { username: string } } | null) =>
  game?.hostUserId ?? hostIdFor(game?.host.username ?? "");

export function formatCooldownLabel(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

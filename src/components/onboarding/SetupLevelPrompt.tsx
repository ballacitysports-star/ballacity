import { levelPromptText } from "@/lib/setup-level";
import type { SportLevel } from "@/lib/sport-levels";

/**
 * Shown once under the sports in setup when a player pressed Continue without a level: what the level is for, and a
 * way on without one. Pressing Continue again also moves on.
 */
export function SetupLevelPrompt({
  sports,
  onSkip,
}: {
  sports: { name: string; level?: SportLevel | null }[];
  onSkip: () => void;
}) {
  return (
    <div
      role="alert"
      className="mt-3 rounded-2xl border border-lime/40 bg-lime/10 px-4 py-3 text-sm"
    >
      <p className="font-semibold">{levelPromptText(sports)}</p>
      <p className="mt-0.5 text-muted-foreground">You can also add it later, when you post.</p>
      <button
        type="button"
        onClick={onSkip}
        className="mt-2 inline-flex min-h-11 items-center rounded-full border border-border bg-background px-4 text-sm font-semibold"
      >
        Skip for now
      </button>
    </div>
  );
}

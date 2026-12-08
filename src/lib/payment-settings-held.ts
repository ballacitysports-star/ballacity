import type { GamePaymentSettings } from "@/lib/payments";

/** Settings values by column name: a save's patch, or the input the game editor sends. */
type SentSettings = { readonly [column: string]: unknown };

/**
 * Whether a stored settings row holds every value a save sent, which tells a write of its own that landed (its answer
 * lost) from settings saved somewhere else. A value left undefined was not sent, and a column the row lacks counts as
 * null. The deadline is compared as an instant: the API hands it back in its own format ("+00:00", not the "Z" a form
 * sends).
 */
export function holdsSent(row: GamePaymentSettings, sent: SentSettings): boolean {
  const stored = row as unknown as Record<string, unknown>;
  return Object.entries(sent).every(([key, value]) => {
    if (value === undefined) return true;
    const have = stored[key];
    if (key === "payment_deadline" && typeof value === "string" && typeof have === "string") {
      return Date.parse(value) === Date.parse(have);
    }
    return JSON.stringify(value ?? null) === JSON.stringify(have ?? null);
  });
}

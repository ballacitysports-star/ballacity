/**
 * On every moderation queue card: what Restore on this report would leave in place, and why, before a moderator presses
 * it. Restore undoes only what this report's own action did (moderation-restore.ts); the sentences come from the same
 * rule Restore runs (listReports' restoreKeeps), so the card and the outcome agree.
 */
export function RestoreKeeps({ keeps }: { keeps: string[] }) {
  if (!keeps.length) return null;
  return (
    <div className="sm:col-span-2">
      <dt className="text-muted-foreground">Restore keeps in place</dt>
      <dd>
        <ul className="list-disc space-y-0.5 pl-4">
          {keeps.map((k) => (
            <li key={k}>{k}</li>
          ))}
        </ul>
      </dd>
    </div>
  );
}

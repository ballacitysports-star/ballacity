/**
 * A stored instant (an ISO timestamp, as Postgres hands back a timestamptz) as the value of an
 * `<input type="datetime-local">`, in the device's local time.
 *
 * The input's value is local wall time, and Save turns it back into an instant with `new Date(value)`, so the two must
 * agree. Cutting the ISO string to 16 characters showed the UTC time as if it were local, and every Save then moved the
 * saved time by the device's UTC offset, whether or not the host touched it. "" for no value or one that is not a time.
 */
export function datetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The instant to save for a `datetime-local` value that was shown from `storedIso` (what the settings held): the stored
 * instant itself while the value is unchanged, otherwise the instant the local time names. On the night clocks go back,
 * one local time names two instants and `new Date(value)` takes the earlier, and the input drops seconds, so sending an
 * untouched value back through it could move the saved time. null for an empty value.
 */
export function instantToSave(value: string, storedIso: string | null | undefined): string | null {
  if (!value) return null;
  if (storedIso && value === datetimeLocalValue(storedIso))
    return new Date(storedIso).toISOString();
  return new Date(value).toISOString();
}

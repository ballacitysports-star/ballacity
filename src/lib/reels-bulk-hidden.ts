import { setReelsHidden } from "@/lib/reels.functions";

/**
 * The Profile tab's bulk Hide / Show on the selected reels. A failure is passed on, but the list is reloaded first
 * (`onChanged`): a bulk Show can show some of the reels and then be refused for another held meanwhile, and the list
 * must then show what is saved, not what was there before.
 */
export async function setSelectedReelsHidden(
  reelIds: string[],
  hidden: boolean,
  onChanged?: () => void,
): Promise<void> {
  try {
    await setReelsHidden({ data: { reelIds, hidden } });
  } catch (e) {
    onChanged?.();
    throw e;
  }
}

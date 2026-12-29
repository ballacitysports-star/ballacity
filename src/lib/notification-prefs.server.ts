/**
 * Members' saved notification settings, read by the server before it pushes to their phone. The rules (categories,
 * defaults, legacy names) are the app's own, from notification-prefs-core.ts.
 */
import { isAllowedIn, mergeNotifPrefs, type NotifPrefs } from "@/lib/notification-prefs-core";

// Any Supabase client (typed or a test stub).
type Admin = { from: (...args: any[]) => any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Each member's notification settings (notification_preferences.prefs), merged exactly as the
 * app merges them; a member with no saved row gets the defaults. One query. Throws when the read
 * fails: no caller pushes on a guess.
 */
export async function readNotifPrefs(
  admin: Admin,
  userIds: string[],
): Promise<Map<string, NotifPrefs>> {
  const { data, error } = await admin
    .from("notification_preferences")
    .select("user_id, prefs")
    .in("user_id", userIds);
  if (error) throw new Error(error.message);
  const stored = new Map(
    ((data ?? []) as { user_id: string; prefs?: unknown }[]).map((r) => [
      String(r.user_id),
      r.prefs,
    ]),
  );
  return new Map(
    userIds.map((u) => {
      // The database answers with ids in lower case, however the caller spelt them.
      const p = stored.get(u) ?? stored.get(u.toLowerCase());
      return [
        u,
        mergeNotifPrefs(p && typeof p === "object" ? (p as Record<string, unknown>) : null),
      ];
    }),
  );
}

/**
 * Which of these members want a notification of `type` pushed to their phone. One query, tried twice, because a push
 * not sent now is never sent. When both fail it answers nobody and never throws: the in-app notification is written
 * either way, and a push a member may have turned off is never sent on a guess.
 */
export async function membersWantingPush(
  admin: Admin,
  userIds: string[],
  type: string,
): Promise<Set<string>> {
  try {
    const read = () => readNotifPrefs(admin, userIds);
    const prefs = await read().catch(read);
    return new Set(userIds.filter((u) => isAllowedIn(prefs.get(u)!, type, "push")));
  } catch (e) {
    console.warn("[push] notification settings unavailable; no push", type, e);
    return new Set();
  }
}

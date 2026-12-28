import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import { useAuth } from "@/hooks/use-auth";
import { isAllowed, readNotifPrefsForAlerts } from "@/lib/notification-prefs";
import { openDeepLink } from "@/lib/deep-links";
import type { PushOptIn } from "@/lib/onesignal";

export type Notification = {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
};

export async function createNotification(input: {
  user_id: string;
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
}) {
  try {
    const { createNotificationForUser } = await import("@/lib/notifications.functions");
    await createNotificationForUser({ data: input });
  } catch (e: any) {
    console.warn("notification insert failed", e?.message ?? e);
  }
  // The push (background/closed-app delivery) is sent by createNotificationForUser from the stored notification.
}

export async function listMyNotifications(): Promise<Notification[]> {
  const { data, error } = await supabase
    .from("notifications" as any)
    .select("*")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  return (data ?? []) as unknown as Notification[];
}

export async function markNotificationRead(id: string) {
  const { error } = await supabase
    .from("notifications" as any)
    .update({ read_at: new Date().toISOString() } as any)
    .eq("id", id);
  if (error) throw error;
}

export async function markNotificationUnread(id: string) {
  const { error } = await supabase
    .from("notifications" as any)
    .update({ read_at: null } as any)
    .eq("id", id);
  if (error) throw error;
}

export async function deleteNotification(id: string) {
  const { error } = await supabase
    .from("notifications" as any)
    .delete()
    .eq("id", id);
  if (error) throw error;
}

/**
 * Marks every unread notification of the signed-in user as read, not just the rows on screen: one update on the
 * server, filtered by user and `read_at is null`. RLS ("Users update own notifications") limits it to the caller's
 * own rows. Returns how many rows it changed; throws the PostgREST error so the caller can word it.
 */
export async function markAllNotificationsRead(userId?: string): Promise<number> {
  let uid = userId;
  if (!uid) {
    const { data: u } = await supabase.auth.getUser();
    uid = u.user?.id;
  }
  if (!uid) throw new Error("AUTH_REQUIRED");
  const { error, count } = await supabase
    .from("notifications" as any)
    .update({ read_at: new Date().toISOString() } as any, { count: "exact" })
    .eq("user_id", uid)
    .is("read_at", null);
  if (error) throw error;
  return count ?? 0;
}

/** The signed-in user's true number of unread notifications, counted on the server (not the loaded rows). */
export async function countUnreadNotifications(
  userId: string,
  opts: { excludeType?: string } = {},
): Promise<number> {
  let q = supabase
    .from("notifications" as any)
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("read_at", null);
  if (opts.excludeType) q = q.neq("type", opts.excludeType);
  const { count, error } = await q;
  if (error) throw error;
  return count ?? 0;
}

/**
 * The signed-in user's unread notification count from the server, kept fresh by realtime, with `refresh` and
 * `setCount` so a screen that changes read state can update it at once. `count` is null while unknown (not
 * answered yet, or the first read failed).
 *
 * `scope` keeps each caller's realtime channel separate: two components asking
 * for the same channel name at once would subscribe to it twice.
 */
export function useUnreadNotificationCountState(
  scope = "",
  opts: { excludeType?: string } = {},
): { count: number | null; refresh: () => void; setCount: (next: number | null) => void } {
  const excludeType = opts.excludeType;
  const { user } = useAuth();
  // null until the server has answered: "unknown" is not "nothing unread".
  const [count, setCount] = useState<number | null>(null);
  const fetchRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!user) {
      setCount(0);
      fetchRef.current = () => {};
      return;
    }
    let cancelled = false;
    setCount(null);
    // Reads, numbered as they are sent. The read on mount, the one on SUBSCRIBED and one per event can be out at
    // once and answer in either order: an older count must not replace a newer one.
    let readsSent = 0;
    let newestReadApplied = 0;
    const fetchCount = async () => {
      const readNo = ++readsSent;
      try {
        const c = await countUnreadNotifications(user.id, { excludeType });
        if (!cancelled && readNo > newestReadApplied) {
          newestReadApplied = readNo;
          setCount(c);
        }
      } catch {
        // Keep the last known count (or null, "unknown"): a failed read is not "nothing unread".
      }
    };
    fetchRef.current = () => void fetchCount();
    fetchCount();

    const channel = liveChannel(`notif-count-${scope}${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${user.id}` },
        fetchCount,
      )
      // Count again on every SUBSCRIBED, the first included: the read on mount may have been answered before
      // changes were live, and changes made while the channel was down are not replayed.
      .subscribe(
        onLive(() => {
          if (!cancelled) void fetchCount();
        }),
      );
    return () => {
      cancelled = true;
      fetchRef.current = () => {};
      supabase.removeChannel(channel);
    };
  }, [user?.id, excludeType]);

  const refresh = useCallback(() => fetchRef.current(), []);
  return { count, refresh, setCount };
}

export function useUnreadNotificationCount(scope = "", opts: { excludeType?: string } = {}) {
  return useUnreadNotificationCountState(scope, opts).count ?? 0;
}

export function useUnreadMessageCount() {
  const { user } = useAuth();
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!user) {
      setCount(0);
      return;
    }
    let cancelled = false;
    // Numbered as sent, so an older count answering last cannot replace a newer one.
    let readsSent = 0;
    let newestReadApplied = 0;
    const fetchCount = async () => {
      const readNo = ++readsSent;
      const { count: c } = await supabase
        .from("notifications" as any)
        .select("*", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("type", "message")
        .is("read_at", null);
      if (cancelled || readNo < newestReadApplied) return;
      newestReadApplied = readNo;
      setCount(c ?? 0);
    };
    fetchCount();

    const channel = liveChannel(`notif-msg-count-${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${user.id}` },
        fetchCount,
      )
      // Count again on every SUBSCRIBED, the first included, for the same reason as the hook above.
      .subscribe(
        onLive(() => {
          if (!cancelled) void fetchCount();
        }),
      );
    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, [user?.id]);

  return count;
}

// ----- Browser push notifications (Web Notifications API) -----

const PUSH_DISMISS_KEY = "openrun.pushPromptDismissed.v1";

export function pushPermissionState(): "granted" | "denied" | "default" | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return window.Notification.permission;
}

export type PushEnableResult = {
  permission: NotificationPermission | "unsupported";
  /** Whether this device now has a push subscription, so alerts can arrive while the app is closed. */
  subscribed: boolean;
  /**
   * Set when the browser allows alerts but the push service could not be used from this device: it could not be
   * loaded or set up, or did not finish in time (a weak or dropped connection, an ad blocker, a privacy setting).
   * Tapping again on the same page rarely helps, and the Alerts tab may have no "Turn on" to offer while it
   * lasts, so a caller must not send the member there to try again before saying what ends it.
   */
  unreachable?: true;
};

declare global {
  interface Window {
    /**
     * Taps ask the browser directly, before the push SDK: its opt-in broke off while the browser had still to be
     * asked, or it was out of reach and the browser's own question came back unanswered. It stays set until an
     * opt-in shows the SDK runs, so no later tap waits on that SDK again before asking.
     */
    __openrunAskBrowserDirectly?: boolean;
  }
}

/** The opt-in once the browser allows alerts, and what it came to. */
async function optInAllowed(): Promise<PushEnableResult> {
  const outcome = await pushOptIn();
  // The push SDK ran its opt-in to the end: it can be given the asking again.
  if (outcome === "subscribed" || outcome === "not_subscribed") {
    window.__openrunAskBrowserDirectly = false;
  }
  return outcome === "unavailable"
    ? { permission: "granted", subscribed: false, unreachable: true }
    : { permission: "granted", subscribed: outcome === "subscribed" };
}

/** What the browser holds now. Read through a call: it changes while the code waits, and the type checker cannot know. */
const heldPermission = (): NotificationPermission => window.Notification.permission;

/**
 * Asks the browser itself. "default" when its question went unanswered, or was never put up.
 *
 * Safari does not ask outside a tap, and a tap counts for about five seconds. Asked later than that it answers
 * "denied" at once and leaves the permission as it was: nobody was asked and nothing is blocked. The permission the
 * browser holds afterwards is what tells that apart from a real no.
 */
async function askBrowser(): Promise<NotificationPermission> {
  let answer: unknown;
  try {
    answer = await window.Notification.requestPermission();
  } catch {
    return window.Notification.permission;
  }
  const held = window.Notification.permission;
  if (answer === "denied" && held === "default") return "default";
  // An old browser that answers through a callback, not a promise: go by what it holds.
  return answer === "granted" || answer === "denied" || answer === "default" ? answer : held;
}

/**
 * The app's one way to turn push on for this device: asks the browser if needed and creates the device's push
 * subscription. A "granted" permission alone is not success: the subscription can still fail (a blocked SDK, a
 * failed opt-in), and `subscribed` says whether it exists.
 *
 * One tap raises the browser's question at most once. A "default" permission in the answer means it was closed
 * without an answer, or (rarely) that it could not be put up: the opt-in broke off first or never asked, or the
 * browser would not ask so long after the tap. The next tap asks again, and where the push SDK was the reason, asks
 * the browser first.
 *
 * It always ends: every wait on the push SDK has a limit (optInOneSignalPushOutcome). Before the question that
 * limit is short enough for the browser still to be asked in the same tap. Once the browser allows alerts, the
 * push service has PUSH_OPT_IN_DEADLINE_MS to make the subscription, whichever way the yes came. One attempt gets
 * that time again: after a yes to the SDK's own question, one that broke off or ended with no subscription is made
 * once more.
 */
export async function requestPushPermission(): Promise<PushEnableResult> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return { permission: "unsupported", subscribed: false };
  }
  if (window.Notification.permission === "denied") {
    return { permission: "denied", subscribed: false };
  }
  if (window.Notification.permission === "granted") {
    // Already allowed in the browser, but the device may still lack a push subscription
    // (needed for delivery while the app is closed).
    return optInAllowed();
  }
  let permission: NotificationPermission = window.Notification.permission;
  // The push SDK could not be used at all in this tap (blocked, or it never started).
  let sdkOutOfReach = false;
  if (!window.__openrunAskBrowserDirectly) {
    // Prompt through OneSignal so permission AND the push subscription are created.
    const first = await pushOptIn();
    if (first === "subscribed") return { permission: "granted", subscribed: true };
    permission = heldPermission();
    // The member said yes to the SDK's question and the push service then did not finish in the time it has after
    // an answer. A second opt-in straight after would wait that long again for the same service.
    if (permission === "granted" && first === "unavailable") {
      return { permission, subscribed: false, unreachable: true };
    }
    if (permission === "default") {
      // The SDK's opt-in put the browser's question up itself. Still unanswered after it, the member closed that
      // question: asking here as well would raise it a second time in the same tap.
      if (first === "not_subscribed") return { permission, subscribed: false };
      // The opt-in broke off or never came to an end, and may have put the question up first. Not asked again in
      // this tap; the next tap asks the browser directly, so nobody is left with no way to be asked.
      if (first === "failed") {
        window.__openrunAskBrowserDirectly = true;
        return { permission, subscribed: false };
      }
      // "unavailable": the SDK never reached its opt-in, so nothing has asked yet.
      sdkOutOfReach = true;
    }
  }
  if (permission === "default") {
    permission = await askBrowser();
    // Some browsers only put their question up during a tap, and the wait for a push service that is not ready
    // uses most of one. Still unanswered after that wait, the question may never have been seen: later taps ask
    // the browser before anything else. The flag is not cleared here, so that holds for every tap until the
    // question is answered, not for every other one.
    if (permission === "default" && sdkOutOfReach) window.__openrunAskBrowserDirectly = true;
  }
  if (permission !== "granted") return { permission, subscribed: false };
  // Allowed now, but there is no subscription yet: try once more and report what actually happened.
  return optInAllowed();
}

/** The device's push opt-in, and whether it could be tried at all. Never throws. */
async function pushOptIn(): Promise<PushOptIn> {
  try {
    const { optInOneSignalPushOutcome } = await import("@/lib/onesignal");
    return await optInOneSignalPushOutcome();
  } catch (e) {
    console.warn("[push] onesignal opt-in failed", e);
    return "unavailable";
  }
}

export function dismissPushPrompt() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PUSH_DISMISS_KEY, "1");
  } catch {
    /* ignore */
  }
}

export function isPushPromptDismissed(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(PUSH_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

function showBrowserNotification(n: Pick<Notification, "title" | "body" | "link" | "type">) {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (window.Notification.permission !== "granted") return;
  if (typeof document !== "undefined" && document.visibilityState === "visible") return; // don't double-notify
  if (!isAllowed(n.type, "push")) return;

  try {
    const native = new window.Notification(n.title, {
      body: n.body ?? undefined,
      icon: "/favicon.ico",
      badge: "/favicon.ico",
      tag: `openrun-${n.type}`,
    });
    native.onclick = () => {
      window.focus();
      openDeepLink(n.link, n.type);
      native.close();
    };
  } catch {
    /* ignore */
  }
}

/**
 * Subscribes to inserted notifications for the signed-in user and surfaces
 * them as toast + (when permitted) native browser push notifications.
 * Mount this once near the app root.
 */
export function useNotificationPush() {
  const { user } = useAuth();
  useEffect(() => {
    if (!user) return;
    const stopPrefsRead = readNotifPrefsForAlerts(user.id);
    let active = true;
    // Track grouped message counts per conversation (resets on unmount/page reload)
    const messageGroups = new Map<string, number>();
    // wait makes SUBSCRIBED mean inserts are being delivered. There is no catch-up on SUBSCRIBED: this channel only
    // pops a toast per new row, so re-reading would pop old ones again. A row missed before the stream was live
    // still shows up through the list and count channels, which do re-read.
    const channel = liveChannel(`notif-push-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${user.id}`,
        },
        (payload) => {
          if (!active) return;
          const n = payload.new as Notification;

          // For message notifications, suppress popup when already viewing that thread
          let convId: string | null = null;
          if (n.type === "message" && n.link) {
            const m = n.link.match(/\/messages\/([^/?#]+)/);
            convId = m ? m[1] : null;
            if (typeof window !== "undefined" && convId) {
              const viewingThisThread =
                window.location.pathname.startsWith(`/messages/${convId}`) &&
                document.visibilityState === "visible";
              if (viewingThisThread) return; // skip toast + native push entirely
            }
          }

          if (isAllowed(n.type, "inApp")) {
            import("sonner").then(({ toast }) => {
              const isApproval = n.type === "join_approved" || n.type === "join_declined";
              const fn =
                n.type === "join_approved"
                  ? toast.success
                  : n.type === "join_declined"
                    ? toast.error
                    : toast;

              // Group consecutive messages from the same conversation under one toast
              if (n.type === "message" && convId) {
                const prev = messageGroups.get(convId) ?? 0;
                const next = prev + 1;
                messageGroups.set(convId, next);
                const toastId = `msg-${convId}`;
                const title = next > 1 ? `${next} new messages` : n.title;
                const description =
                  next > 1 ? `${n.title}${n.body ? `: ${n.body}` : ""}` : (n.body ?? undefined);
                toast(title, {
                  id: toastId,
                  description,
                  action: n.link
                    ? {
                        label: "Open",
                        onClick: () => {
                          messageGroups.delete(convId!);
                          openDeepLink(n.link, n.type);
                        },
                      }
                    : undefined,
                  duration: 5000,
                  onDismiss: () => messageGroups.delete(convId!),
                  onAutoClose: () => messageGroups.delete(convId!),
                });
              } else {
                fn(n.title, {
                  description: n.body ?? undefined,
                  action: n.link
                    ? {
                        label: "Open",
                        onClick: () => {
                          openDeepLink(n.link, n.type);
                        },
                      }
                    : undefined,
                  duration: isApproval ? 8000 : 5000,
                });
              }
            });
          }
          showBrowserNotification(n);
        },
      )
      .subscribe();
    return () => {
      active = false;
      stopPrefsRead();
      supabase.removeChannel(channel);
    };
  }, [user?.id]);
}

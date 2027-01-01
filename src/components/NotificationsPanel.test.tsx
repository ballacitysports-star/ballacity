// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ nav: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => router.nav,
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));

const auth = vi.hoisted(() => ({
  user: { id: "me", app_metadata: {} } as { id: string; app_metadata: object } | null,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: auth.user, loading: false }) }));

const staff = vi.hoisted(() => ({ isSuperadmin: false, isAdmin: false, isModerator: false }));
vi.mock("@/hooks/use-staff-access", () => ({
  useStaffAccess: () => ({ access: staff, loading: false }),
}));

const n = vi.hoisted(() => ({
  serverUnread: 0 as number | null,
  setCount: vi.fn(),
  refresh: vi.fn(),
  markAll: vi.fn(),
  permission: "granted" as "granted" | "denied" | "default" | "unsupported",
  requestPush: vi.fn(),
  items: [] as unknown[],
  markRead: vi.fn(),
}));
vi.mock("@/lib/notifications", () => ({
  listMyNotifications: async () => n.items,
  markAllNotificationsRead: n.markAll,
  markNotificationRead: n.markRead,
  markNotificationUnread: vi.fn(),
  deleteNotification: vi.fn(),
  pushPermissionState: () => n.permission,
  requestPushPermission: n.requestPush,
  dismissPushPrompt: vi.fn(),
  isPushPromptDismissed: () => false,
  useUnreadNotificationCountState: () => ({
    count: n.serverUnread,
    refresh: n.refresh,
    setCount: n.setCount,
  }),
}));

const device = vi.hoisted(() => ({ state: "subscribed" as string, checks: 0 }));
vi.mock("@/lib/onesignal", () => ({
  devicePushSubscriptionState: async () => {
    device.checks += 1;
    return device.state;
  },
}));

const delivery = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/lib/push-delivery", () => ({ loadPushDeliveryIssues: delivery.load }));

// The Alerts-tab preferences: whether the saved settings answered, and what a save does, per test.
const prefsStore = vi.hoisted(() => ({
  status: "answered" as "loading" | "failed" | "answered",
  retry: vi.fn(),
  save: vi.fn(async (..._args: unknown[]) => {}),
}));
vi.mock("@/lib/notification-prefs", () => ({
  CATEGORY_META: new Proxy({}, { get: (_t, k) => ({ label: String(k), description: "" }) }),
  setNotifPref: (...args: unknown[]) => prefsStore.save(...args),
  useNotifPrefs: () =>
    new Proxy({}, { get: () => ({ inApp: true, push: true }) }) as Record<string, unknown>,
  useHydrateNotifPrefs: () => ({ status: prefsStore.status, retry: prefsStore.retry }),
}));
vi.mock("@/lib/notification-actors", () => ({
  useNotificationActorId: () => null,
  usePrefetchNotificationActors: () => {},
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatarById: () => null }));
vi.mock("@/lib/deep-links", () => ({
  resolveNotificationTarget: (row: { link?: string }) => row.link ?? "/",
}));

// Each channel() call gets its own channel, recorded with its name, options and subscribe callback. No status is
// ever sent on its own: a test that needs SUBSCRIBED calls the recorded callback.
type StatusCb = (status: string, err?: Error) => void;
const rt = vi.hoisted(() => ({
  opened: [] as { name: string; options: unknown; onStatus?: StatusCb }[],
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    channel: (name: string, options?: unknown) => {
      const entry: (typeof rt.opened)[number] = { name, options };
      rt.opened.push(entry);
      const channel = {
        on: () => channel,
        subscribe: (cb?: StatusCb) => {
          entry.onStatus = cb;
          return channel;
        },
      };
      return channel;
    },
    removeChannel: () => {},
  },
}));

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), plain: vi.fn() }));
vi.mock("sonner", () => ({
  toast: Object.assign(toasts.plain, { success: toasts.success, error: toasts.error }),
}));

import { NotificationsPanel, PushPrompt } from "./NotificationsPanel";

const issue = {
  id: "d1",
  created_at: "2026-11-19T10:00:00Z",
  error: "OneSignal 400: invalid_player_ids",
  notification_id: "n1",
  status: "failed",
  channel: "push",
};

beforeEach(() => {
  delivery.load.mockResolvedValue([issue]);
  window.localStorage.clear();
  rt.opened.length = 0;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  auth.user = { id: "me", app_metadata: {} };
  staff.isSuperadmin = false;
  n.serverUnread = 0;
  n.permission = "granted";
  n.items = [];
  device.state = "subscribed";
  device.checks = 0;
  prefsStore.status = "answered";
});

async function renderPanel() {
  render(<NotificationsPanel />);
  await act(async () => {});
}

describe("NotificationsPanel push notices", () => {
  it("never shows a member the push delivery diagnostics or the provider's reason", async () => {
    await renderPanel();
    expect(screen.queryByText("Push delivery issue")).toBeNull();
    expect(document.body.textContent).not.toMatch(/OneSignal|invalid_player_ids/);
    expect(delivery.load).not.toHaveBeenCalled();
  });

  it("keeps the delivery diagnostics for superadmins", async () => {
    staff.isSuperadmin = true;
    await renderPanel();
    expect(await screen.findByText("Push delivery issue")).toBeTruthy();
    expect(delivery.load).toHaveBeenCalledWith(expect.anything(), "me");
  });

  it("offers a member a plain prompt when push is not allowed yet, through the app's enable flow", async () => {
    n.permission = "default";
    n.requestPush.mockResolvedValue({ permission: "granted", subscribed: true });
    await renderPanel();
    expect(screen.getByText("Turn on push notifications")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(n.requestPush).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Push notifications are on for this device."),
    );
  });

  it("offers the prompt when push is allowed but this device is not subscribed", async () => {
    device.state = "not_subscribed";
    n.requestPush.mockResolvedValue({ permission: "granted", subscribed: true });
    await renderPanel();
    expect(await screen.findByText("Turn on push notifications")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    // The app's one enable path: with the browser already allowing alerts it asks nothing and only makes the
    // device's subscription.
    await waitFor(() => expect(n.requestPush).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Push notifications are on for this device."),
    );
    // Subscribed now: the prompt has nothing left to offer.
    await waitFor(() => expect(screen.queryByText("Turn on push notifications")).toBeNull());
  });

  it("says try again when push is allowed and the subscription could not be made", async () => {
    device.state = "not_subscribed";
    n.requestPush.mockResolvedValue({ permission: "granted", subscribed: false });
    await renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Couldn't turn on push notifications on this device. Please try again.",
      ),
    );
    expect(toasts.success).not.toHaveBeenCalled();
    // The prompt stays for that other go.
    expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
  });

  it("names what helps, not 'try again', when push is allowed and the push service did not answer in time", async () => {
    // The push service is set up on this device and its opt-in stalled: a weak connection. Tapping again on the
    // same page rarely helps, whether or not the browser had been asked before.
    device.state = "not_subscribed";
    n.requestPush.mockResolvedValue({
      permission: "granted",
      subscribed: false,
      unreachable: true,
    });
    await renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      // Three steps to read: it stays up longer than a toast's usual four seconds.
      expect(toasts.error).toHaveBeenCalledWith(
        "Couldn't turn on push notifications on this device. Check your connection, then close and reopen BallaCity. An ad blocker or a privacy setting can also stop them.",
        { duration: 10_000 },
      ),
    );
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("says alerts are blocked when the browser came to block them while the prompt was up", async () => {
    // Allowed when the page was opened, blocked in the browser's settings since: the answer is the browser's.
    device.state = "not_subscribed";
    n.requestPush.mockResolvedValue({ permission: "denied", subscribed: false });
    await renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(toasts.plain).toHaveBeenCalledWith(
        "Notifications are blocked. Allow them for BallaCity in your browser or phone settings.",
      ),
    );
    expect(await screen.findByText("Push notifications are blocked")).toBeTruthy();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("shows no prompt when this device already gets push", async () => {
    await renderPanel();
    expect(screen.queryByText("Turn on push notifications")).toBeNull();
  });

  describe("while the push service is still being set up on this device", () => {
    const pass = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("goes on looking after the first few looks, and offers Turn on once the service is ready", async () => {
      // A weak connection: the member was told to reopen BallaCity and try again here, and the push service is
      // ready only after the first few looks. A tab that had stopped looking would offer nothing until BallaCity
      // was put away and brought back, or the tab was opened again.
      device.state = "unknown";
      await renderPanel();
      await pass(20_000);
      expect(screen.queryByText("Turn on push notifications")).toBeNull();

      device.state = "not_subscribed";
      await pass(5_000);
      expect(screen.getByText("Turn on push notifications")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
      // Known now: it stops looking.
      const looks = device.checks;
      await pass(60_000);
      expect(device.checks).toBe(looks);
    });

    it("looks every two seconds at first, then every five, and gives up after two minutes more", async () => {
      device.state = "unknown";
      await renderPanel();
      expect(device.checks).toBe(1);
      await pass(8_000);
      expect(device.checks).toBe(5);
      await pass(4_999);
      expect(device.checks).toBe(5);
      await pass(1);
      expect(device.checks).toBe(6);
      // Twenty-four slower looks in all, two minutes of them.
      await pass(23 * 5_000);
      expect(device.checks).toBe(29);
      await pass(10 * 60_000);
      expect(device.checks).toBe(29);
    });

    it("looks again when BallaCity comes back to the front, however late", async () => {
      device.state = "unknown";
      await renderPanel();
      // The timed looks are over: about two minutes.
      await pass(10 * 60_000);
      expect(device.checks).toBe(29);
      expect(screen.queryByText("Turn on push notifications")).toBeNull();

      // The push service is ready by the time the member comes back from another app.
      device.state = "not_subscribed";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(device.checks).toBe(30);
      expect(screen.getByText("Turn on push notifications")).toBeTruthy();

      // Not once the tab is left.
      cleanup();
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(device.checks).toBe(30);
    });

    it("stops looking when the tab is left between two looks", async () => {
      device.state = "unknown";
      await renderPanel();
      expect(device.checks).toBe(1);
      // The next look is two seconds off.
      cleanup();
      await pass(60_000);
      expect(device.checks).toBe(1);
    });

    it("stops looking when the tab is left, also with a look under way", async () => {
      device.state = "unknown";
      await renderPanel();
      // The next look starts, and the tab is left before it has its answer.
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(device.checks).toBe(2);
      cleanup();
      await pass(60_000);
      expect(device.checks).toBe(2);
    });
  });

  it("does not report success when the browser allows push but no subscription was made", async () => {
    n.permission = "default";
    n.requestPush.mockResolvedValue({ permission: "granted", subscribed: false });
    device.state = "not_subscribed";
    await renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Couldn't turn on push notifications on this device. Please try again.",
      ),
    );
    expect(toasts.success).not.toHaveBeenCalled();
    // Still no subscription, so the prompt stays to try again instead of contradicting the toast.
    expect(await screen.findByText("Turn on push notifications")).toBeTruthy();
  });

  it("names the likely cause, not 'try again', when the push service cannot be reached from this device", async () => {
    // An ad blocker: the browser said yes and nothing could subscribe. The device's state stays unknown then, so
    // the prompt goes; a toast telling the member to try again would point at a button that is no longer there.
    n.permission = "default";
    n.requestPush.mockResolvedValue({
      permission: "granted",
      subscribed: false,
      unreachable: true,
    });
    device.state = "unknown";
    await renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      // Three steps to read: it stays up longer than a toast's usual four seconds.
      expect(toasts.error).toHaveBeenCalledWith(
        "Couldn't turn on push notifications on this device. Check your connection, then close and reopen BallaCity. An ad blocker or a privacy setting can also stop them.",
        { duration: 10_000 },
      ),
    );
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("says push is still off when the tap ends with the browser's question unanswered", async () => {
    // Closed without an answer, or it could not be put up at all this time. Either way the tap must not end with
    // nothing on screen.
    n.permission = "default";
    n.requestPush.mockResolvedValue({ permission: "default", subscribed: false });
    await renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(toasts.plain).toHaveBeenCalledWith(
        "Push notifications are still off. Tap Turn on to try again.",
      ),
    );
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.success).not.toHaveBeenCalled();
    // The prompt is still there to tap.
    expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
  });

  it("never offers a managed child the prompt, even before the browser has been asked", async () => {
    auth.user = { id: "kid", app_metadata: { managed: true } };
    for (const permission of ["default", "denied", "granted"] as const) {
      n.permission = permission;
      device.state = "not_subscribed";
      await renderPanel();
      expect(screen.queryByText("Turn on push notifications")).toBeNull();
      expect(screen.queryByText("Push notifications are blocked")).toBeNull();
      cleanup();
    }
    expect(n.requestPush).not.toHaveBeenCalled();
  });

  it("paints nothing on the first render, before the real permission and dismissal are known", () => {
    // renderToString runs no effects: this is what the first paint shows.
    for (const permission of ["default", "granted", "denied"] as const) {
      n.permission = permission;
      expect(renderToString(<PushPrompt />)).toBe("");
    }
  });
});

describe("NotificationsPanel mark all read", () => {
  it("shows the server's unread count, not the loaded rows", async () => {
    n.serverUnread = 250;
    n.items = [];
    await renderPanel();
    expect(screen.getByRole("button", { name: /Mark all read \(250\)/ })).toBeTruthy();
  });

  it("marks every unread notification on the server and reports how many", async () => {
    n.serverUnread = 250;
    n.markAll.mockResolvedValue(250);
    await renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /Mark all read/ }));
    await waitFor(() => expect(n.markAll).toHaveBeenCalledWith("me"));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Marked 250 notifications as read"),
    );
    expect(n.setCount).toHaveBeenCalledWith(0);
    expect(n.refresh).toHaveBeenCalled();
  });

  it("puts the count back and words the failure plainly, without the raw error", async () => {
    n.serverUnread = 3;
    n.markAll.mockRejectedValue({ message: "JWT expired xyz", code: "PGRST301" });
    await renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /Mark all read/ }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    const text = toasts.error.mock.calls[0][0] as string;
    expect(text).not.toMatch(/JWT|PGRST|xyz/);
    expect(n.setCount).toHaveBeenLastCalledWith(3);
  });

  it("stays usable with the loaded unread count when the server count is unknown", async () => {
    n.serverUnread = null;
    n.items = [
      { id: "a", read_at: null, created_at: "2026-11-19T10:00:00Z", type: "system", title: "A" },
      { id: "b", read_at: null, created_at: "2026-11-19T09:00:00Z", type: "system", title: "B" },
    ];
    await renderPanel();
    const b = (await screen.findByRole("button", {
      name: /Mark all read \(2\)/,
    })) as HTMLButtonElement;
    expect(b.disabled).toBe(false);
  });

  it("is disabled when the server says nothing is unread", async () => {
    await renderPanel();
    const b = screen.getByRole("button", { name: /Mark all read/ }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
  });
});

describe("NotificationsPanel opening an alert", () => {
  const unreadInvite = {
    id: "inv",
    read_at: null,
    created_at: "2026-11-19T10:00:00Z",
    type: "game_invite",
    title: "You're invited",
    link: "/games/g1?invite=1",
  };

  it("opens the alert at once, without waiting for the read mark to be saved", async () => {
    n.items = [unreadInvite];
    let settle: () => void = () => {};
    n.markRead.mockReturnValue(new Promise<void>((resolve) => (settle = resolve)));
    await renderPanel();
    fireEvent.click(await screen.findByText("You're invited"));
    // The save has not answered, and the alert is already being opened.
    expect(n.markRead).toHaveBeenCalledWith("inv");
    expect(router.nav).toHaveBeenCalledWith({ href: "/games/g1?invite=1" });
    expect(n.refresh).not.toHaveBeenCalled();
    await act(async () => settle());
    expect(n.refresh).toHaveBeenCalled();
  });

  it("still opens the alert when the read mark fails, and leaves the count alone", async () => {
    n.items = [unreadInvite];
    n.markRead.mockRejectedValue(new Error("offline"));
    await renderPanel();
    fireEvent.click(await screen.findByText("You're invited"));
    expect(router.nav).toHaveBeenCalledWith({ href: "/games/g1?invite=1" });
    await act(async () => {});
    expect(n.refresh).not.toHaveBeenCalled();
  });

  it("does not mark an alert that is already read", async () => {
    n.items = [{ ...unreadInvite, read_at: "2026-11-19T11:00:00Z" }];
    await renderPanel();
    fireEvent.click(await screen.findByText("You're invited"));
    expect(n.markRead).not.toHaveBeenCalled();
    expect(router.nav).toHaveBeenCalledWith({ href: "/games/g1?invite=1" });
  });
});

describe("NotificationsPanel live list", () => {
  const listChannel = () => rt.opened.find((c) => c.name === "notif-list-me");
  const sendStatus = async (status: string) => {
    await act(async () => listChannel()!.onStatus!(status));
  };

  it("opens the list channel with wait, so SUBSCRIBED means changes are live", async () => {
    await renderPanel();
    expect(listChannel()?.options).toStrictEqual({
      config: { postgres_changes_options: { wait: true } },
    });
  });

  it("re-reads the list and the unread count on the first SUBSCRIBED and on each rejoin", async () => {
    await renderPanel();
    expect(n.refresh).not.toHaveBeenCalled();
    // A row written after the mount load answered but before changes were live.
    n.items = [
      {
        id: "late",
        read_at: null,
        created_at: "2026-11-19T10:00:00Z",
        type: "system",
        title: "Late",
      },
    ];
    await sendStatus("SUBSCRIBED");
    expect(await screen.findByText("Late")).toBeTruthy();
    expect(n.refresh).toHaveBeenCalledTimes(1);

    n.items = [
      {
        id: "gap",
        read_at: null,
        created_at: "2026-11-19T11:00:00Z",
        type: "system",
        title: "Gap",
      },
      ...n.items,
    ];
    await sendStatus("CHANNEL_ERROR");
    await sendStatus("SUBSCRIBED");
    expect(await screen.findByText("Gap")).toBeTruthy();
    expect(n.refresh).toHaveBeenCalledTimes(2);
  });

  it("says Connecting before the first SUBSCRIBED, Live once joined, and Reconnecting after a drop", async () => {
    await renderPanel();
    expect(screen.getByText("Connecting…")).toBeTruthy();
    // An error before the channel has ever joined is still the first connect.
    await sendStatus("TIMED_OUT");
    expect(screen.getByText("Connecting…")).toBeTruthy();
    await sendStatus("SUBSCRIBED");
    expect(screen.getByText("Live")).toBeTruthy();
    await sendStatus("CHANNEL_ERROR");
    expect(screen.getByText("Reconnecting…")).toBeTruthy();
  });

  it("keeps the newest list when an older load answers last", async () => {
    let answerFirst: (rows: unknown[]) => void = () => {};
    const first = new Promise<unknown[]>((resolve) => (answerFirst = resolve));
    const newer = [
      {
        id: "new",
        read_at: null,
        created_at: "2026-11-19T12:00:00Z",
        type: "system",
        title: "Newer",
      },
    ];
    let calls = 0;
    const notifications = await import("@/lib/notifications");
    const spy = vi
      .spyOn(notifications, "listMyNotifications")
      .mockImplementation(() => (++calls === 1 ? first : Promise.resolve(newer)) as never);
    await renderPanel();
    await sendStatus("SUBSCRIBED");
    expect(await screen.findByText("Newer")).toBeTruthy();
    await act(async () =>
      answerFirst([
        {
          id: "old",
          read_at: null,
          created_at: "2026-11-19T09:00:00Z",
          type: "system",
          title: "Older",
        },
      ]),
    );
    expect(screen.getByText("Newer")).toBeTruthy();
    expect(screen.queryByText("Older")).toBeNull();
    spy.mockRestore();
  });

  it("opens the superadmin delivery-log channel without wait, since that table is not published", async () => {
    staff.isSuperadmin = true;
    await renderPanel();
    await screen.findByText("Push delivery issue");
    const deliv = rt.opened.find((c) => c.name === "notif-deliv-me");
    expect(deliv).toBeTruthy();
    expect(deliv!.options).toBeUndefined();
  });
});

describe("NotificationsPanel notification preferences", () => {
  const LOAD_FAILED = "Couldn't load your notification settings.";
  const SAVE_FAILED = "Couldn't save your notification settings. Please try again.";

  it("shows the switches once the saved settings answered", async () => {
    await renderPanel();
    expect(screen.getByRole("switch", { name: "gameReminders push" })).toBeTruthy();
    expect(screen.queryByText(LOAD_FAILED)).toBeNull();
  });

  it("says Loading…, with no switch, until the saved settings answer", async () => {
    prefsStore.status = "loading";
    await renderPanel();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
  });

  it("a failed read shows an error with Try again and no switch", async () => {
    prefsStore.status = "failed";
    await renderPanel();
    expect(screen.getByText(LOAD_FAILED)).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(prefsStore.retry).toHaveBeenCalledTimes(1);
  });

  it("a failed save says so in fixed words, never the raw error", async () => {
    prefsStore.save.mockRejectedValueOnce({
      message: "permission denied for table x",
      code: "42501",
    });
    await renderPanel();
    fireEvent.click(screen.getByRole("switch", { name: "messages push" }));
    expect(prefsStore.save).toHaveBeenCalledWith("messages", "push", false);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(SAVE_FAILED));
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("permission denied");
  });

  it("a save that goes through says nothing", async () => {
    await renderPanel();
    fireEvent.click(screen.getByRole("switch", { name: "messages push" }));
    await act(async () => {});
    expect(prefsStore.save).toHaveBeenCalledWith("messages", "push", false);
    expect(toasts.error).not.toHaveBeenCalled();
  });
});

describe("NotificationsPanel when the list can't be loaded", () => {
  const LOAD_FAILED = "Couldn't load your alerts.";
  const PARTLY_FAILED = "Couldn't load all your alerts.";
  const EMPTY = "You're all caught up";
  const row = (id: string, title: string) => ({
    id,
    read_at: null,
    created_at: "2026-11-19T10:00:00Z",
    type: "system",
    title,
  });
  /** Every load of the list, in the order sent; each test answers or fails them itself. */
  let loads: { answer: (rows: unknown[]) => void; fail: () => void }[] = [];
  let restore = () => {};

  beforeEach(async () => {
    loads = [];
    const spy = vi.spyOn(await import("@/lib/notifications"), "listMyNotifications");
    spy.mockImplementation(
      () =>
        new Promise((resolve, reject) =>
          loads.push({
            answer: (rows) => resolve(rows as never),
            fail: () => reject(new Error("Failed to fetch xyz")),
          }),
        ),
    );
    restore = () => spy.mockRestore();
  });
  afterEach(() => restore());

  const answer = (i: number, rows: unknown[]) => act(async () => loads[i]!.answer(rows));
  const fail = (i: number) => act(async () => loads[i]!.fail());
  const markAll = () => screen.getByRole("button", { name: /Mark all read/ }) as HTMLButtonElement;
  const tryAgain = () => fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const comeBackOnline = () => act(async () => void window.dispatchEvent(new Event("online")));

  it("says so with Try again, never that there is nothing, and Try again loads the list", async () => {
    n.serverUnread = 3;
    await renderPanel();
    // Not shown yet, so not to be marked as read either.
    expect(markAll().disabled).toBe(true);
    await fail(0);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
    expect(document.body.textContent).not.toContain("xyz");
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(markAll().disabled).toBe(true);
    fireEvent.click(markAll());
    expect(n.markAll).not.toHaveBeenCalled();

    tryAgain();
    expect(loads).toHaveLength(2);
    await answer(1, [row("a", "New join request")]);
    expect(screen.getByText("New join request")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(markAll().disabled).toBe(false);
  });

  it("offers Try again again when the second load fails too", async () => {
    await renderPanel();
    await fail(0);
    tryAgain();
    const button = screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await fail(1);
    expect(button.disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
  });

  it("says there is nothing only after an empty answer", async () => {
    await renderPanel();
    expect(screen.queryByText(EMPTY)).toBeNull();
    await answer(0, []);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the list when a later load fails, and does not mark all as read until one answers", async () => {
    n.serverUnread = 2;
    await renderPanel();
    await answer(0, [row("a", "New join request")]);
    await comeBackOnline();
    await fail(1);
    expect(screen.getByText("New join request")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(PARTLY_FAILED);
    expect(markAll().disabled).toBe(true);
    tryAgain();
    await answer(2, [row("b", "Game moved"), row("a", "New join request")]);
    expect(screen.getByText("Game moved")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(markAll().disabled).toBe(false);
  });

  it("a late failure or answer of an earlier load changes nothing after a newer answer", async () => {
    await renderPanel();
    await comeBackOnline();
    await comeBackOnline();
    await answer(2, [row("new", "Newest")]);
    await fail(0);
    await answer(1, [row("old", "Older")]);
    expect(screen.getByText("Newest")).toBeTruthy();
    expect(screen.queryByText("Older")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an earlier load's answer shows, but does not hide that the newest failed", async () => {
    await renderPanel();
    await comeBackOnline();
    await fail(1);
    await answer(0, [row("old", "Older")]);
    expect(screen.getByText("Older")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(PARTLY_FAILED);
  });

  it("another account sees neither the last one's list nor its error", async () => {
    const view = render(<NotificationsPanel />);
    await answer(0, [row("a", "For the first account")]);
    auth.user = { id: "other", app_metadata: {} };
    view.rerender(<NotificationsPanel />);
    expect(screen.queryByText("For the first account")).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    await fail(1);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);

    auth.user = { id: "third", app_metadata: {} };
    view.rerender(<NotificationsPanel />);
    expect(screen.queryByRole("alert")).toBeNull();
    await answer(2, []);
    expect(screen.getByText(EMPTY)).toBeTruthy();
  });
});

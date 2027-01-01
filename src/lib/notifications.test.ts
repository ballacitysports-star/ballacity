import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A PostgREST builder that records every call and resolves to `result`.
const db = vi.hoisted(() => {
  const state = {
    calls: [] as unknown[][],
    result: { count: 0 as number | null, error: null as unknown },
    user: { id: "me" } as { id: string } | null,
  };
  const builder: Record<string, unknown> = {};
  for (const m of ["from", "select", "update", "eq", "neq", "is"]) {
    builder[m] = (...args: unknown[]) => {
      state.calls.push([m, ...args]);
      return builder;
    };
  }
  builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(state.result).then(resolve, reject);
  return { state, builder };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (...args: unknown[]) => (db.builder.from as (...a: unknown[]) => unknown)(...args),
    auth: { getUser: async () => ({ data: { user: db.state.user } }) },
  },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/notification-prefs", () => ({ isAllowed: () => true }));
vi.mock("@/lib/deep-links", () => ({ openDeepLink: () => {} }));
// The push SDK's opt-in, answering as optInOneSignalPushOutcome does (the PushOptIn outcomes in onesignal.ts).
const push = vi.hoisted(() => ({ optIn: vi.fn() }));
vi.mock("@/lib/onesignal", () => ({ optInOneSignalPushOutcome: push.optIn }));

import {
  countUnreadNotifications,
  markAllNotificationsRead,
  requestPushPermission,
} from "./notifications";

beforeEach(() => {
  db.state.calls = [];
  db.state.result = { count: 0, error: null };
  db.state.user = { id: "me" };
});

describe("markAllNotificationsRead", () => {
  it("marks every unread notification of the user in one server update, not just the loaded rows", async () => {
    db.state.result = { count: 250, error: null };
    await expect(markAllNotificationsRead("me")).resolves.toBe(250);
    const [from, update, ...filters] = db.state.calls;
    expect(from).toEqual(["from", "notifications"]);
    expect(update[0]).toBe("update");
    expect(Object.keys(update[1] as object)).toEqual(["read_at"]);
    expect(update[2]).toEqual({ count: "exact" });
    expect(filters).toEqual([
      ["eq", "user_id", "me"],
      ["is", "read_at", null],
    ]);
  });

  it("falls back to the signed-in user when no id is passed", async () => {
    await markAllNotificationsRead();
    expect(db.state.calls).toContainEqual(["eq", "user_id", "me"]);
  });

  it("refuses when nobody is signed in, without touching the table", async () => {
    db.state.user = null;
    await expect(markAllNotificationsRead()).rejects.toThrow("AUTH_REQUIRED");
    expect(db.state.calls).toEqual([]);
  });

  it("throws the server's error so the screen can word it", async () => {
    const err = { message: "permission denied for table notifications", code: "42501" };
    db.state.result = { count: null, error: err };
    await expect(markAllNotificationsRead("me")).rejects.toBe(err);
  });
});

describe("countUnreadNotifications", () => {
  it("counts the user's unread notifications on the server with a head-only query", async () => {
    db.state.result = { count: 137, error: null };
    await expect(countUnreadNotifications("me")).resolves.toBe(137);
    expect(db.state.calls).toEqual([
      ["from", "notifications"],
      ["select", "id", { count: "exact", head: true }],
      ["eq", "user_id", "me"],
      ["is", "read_at", null],
    ]);
  });

  it("can leave one type out, as the inbox badge does for messages", async () => {
    await countUnreadNotifications("me", { excludeType: "message" });
    expect(db.state.calls).toContainEqual(["neq", "type", "message"]);
  });

  it("throws on error instead of reporting zero unread", async () => {
    db.state.result = { count: null, error: { message: "offline" } };
    await expect(countUnreadNotifications("me")).rejects.toEqual({ message: "offline" });
  });
});

describe("requestPushPermission", () => {
  const g = globalThis as unknown as {
    window?: {
      Notification: { permission: NotificationPermission; requestPermission: unknown };
      __openrunAskBrowserDirectly?: boolean;
    };
  };
  let ask: ReturnType<typeof vi.fn>;

  /** A browser whose permission is `permission`, and which answers `answer` when this code asks it itself. */
  function browser(permission: NotificationPermission, answer: NotificationPermission = "granted") {
    ask = vi.fn(async () => {
      g.window!.Notification.permission = answer;
      return answer;
    });
    g.window = { Notification: { permission, requestPermission: ask } };
  }
  /**
   * The push SDK runs: its opt-in puts the browser's own question up, the member answers `answer` (or closes the
   * question, leaving "default"), and the device ends `outcome`.
   */
  function sdkAsks(answer: NotificationPermission, outcome: "subscribed" | "not_subscribed") {
    return async () => {
      g.window!.Notification.permission = answer;
      return outcome;
    };
  }

  afterEach(() => {
    delete g.window;
    push.optIn.mockReset();
  });

  it("reports a subscription when the push opt-in succeeds", async () => {
    browser("default");
    push.optIn.mockImplementation(sdkAsks("granted", "subscribed"));
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks once: a member who closes the browser's question is not asked again in the same tap", async () => {
    browser("default");
    // The SDK's opt-in showed the question; it was closed without an answer.
    push.optIn.mockImplementation(sdkAsks("default", "not_subscribed"));
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "default",
      subscribed: false,
    });
    expect(ask).not.toHaveBeenCalled();
    expect(push.optIn).toHaveBeenCalledTimes(1);
  });

  it("asks the browser itself when the push SDK could not run", async () => {
    browser("default", "granted");
    push.optIn.mockResolvedValue("unavailable");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
      // Allowed, and the push service still out of reach: the Alerts tab has nothing to tap in that state.
      unreachable: true,
    });
    expect(ask).toHaveBeenCalledTimes(1);
    // The opt-in is retried once permission is granted, and its answer is what counts.
    expect(push.optIn).toHaveBeenCalledTimes(2);
  });

  it("does not ask again in the same tap when the SDK's opt-in broke off: it may have asked already", async () => {
    browser("default", "granted");
    // An opt-in that put the question up, saw it closed, and then threw.
    push.optIn.mockResolvedValue("failed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "default",
      subscribed: false,
    });
    expect(ask).not.toHaveBeenCalled();
    expect(push.optIn).toHaveBeenCalledTimes(1);
  });

  it("asks the browser directly on the tap after that, so nobody is left with no way to be asked", async () => {
    browser("default", "granted");
    push.optIn.mockResolvedValueOnce("failed");
    await requestPushPermission();
    expect(ask).not.toHaveBeenCalled();
    // The next tap: the SDK's own asking is what broke, so it is not relied on to ask.
    push.optIn.mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    expect(ask).toHaveBeenCalledTimes(1);
    // One opt-in per tap: the second only after the browser had said yes.
    expect(push.optIn).toHaveBeenCalledTimes(2);
  });

  it("keeps asking the browser first, tap after tap, while its question stays unanswered", async () => {
    browser("default", "default");
    push.optIn.mockResolvedValueOnce("failed");
    await requestPushPermission();
    // Asked directly, and closed without an answer: twice over.
    for (const tap of [1, 2]) {
      await expect(requestPushPermission()).resolves.toEqual({
        permission: "default",
        subscribed: false,
      });
      expect(ask, `tap ${tap}`).toHaveBeenCalledTimes(tap);
      // The SDK whose asking broke is not waited on again before the question.
      expect(push.optIn, `tap ${tap}`).toHaveBeenCalledTimes(1);
    }
    // Answered at last: only now does the opt-in run, to create the subscription.
    ask.mockImplementation(async () => {
      g.window!.Notification.permission = "granted";
      return "granted";
    });
    push.optIn.mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    expect(ask).toHaveBeenCalledTimes(3);
    expect(push.optIn).toHaveBeenCalledTimes(2);
  });

  it("hands the asking back to the push SDK once an opt-in shows that it runs", async () => {
    for (const ran of ["subscribed", "not_subscribed"] as const) {
      browser("default", "granted");
      push.optIn.mockReset();
      push.optIn.mockResolvedValueOnce("failed");
      await requestPushPermission();
      expect(g.window!.__openrunAskBrowserDirectly, ran).toBe(true);
      push.optIn.mockResolvedValueOnce(ran);
      await requestPushPermission();
      expect(g.window!.__openrunAskBrowserDirectly, ran).toBe(false);
    }
    // An opt-in that could not run, or broke off again, proves nothing: the browser is still asked first.
    for (const didNotRun of ["unavailable", "failed"] as const) {
      browser("default", "granted");
      push.optIn.mockReset();
      push.optIn.mockResolvedValueOnce("failed");
      await requestPushPermission();
      push.optIn.mockResolvedValueOnce(didNotRun);
      await requestPushPermission();
      expect(g.window!.__openrunAskBrowserDirectly, didNotRun).toBe(true);
    }
  });

  it("asks the browser first on the next tap when the push service was out of reach and no answer came", async () => {
    // A browser that only asks during a tap may not have shown its question at all, after the wait for a push
    // service that never started. Waiting on that service again would lose the next tap the same way.
    browser("default", "default");
    push.optIn.mockResolvedValue("unavailable");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "default",
      subscribed: false,
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(push.optIn).toHaveBeenCalledTimes(1);

    let optInsBeforeTheQuestion = -1;
    ask.mockImplementation(async () => {
      optInsBeforeTheQuestion = push.optIn.mock.calls.length;
      g.window!.Notification.permission = "granted";
      return "granted";
    });
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
      unreachable: true,
    });
    // Asked before any second wait on the push service; the opt-in came only after the yes.
    expect(optInsBeforeTheQuestion).toBe(1);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(push.optIn).toHaveBeenCalledTimes(2);
  });

  it("goes on asking the browser first on every later tap, not on every other one", async () => {
    browser("default", "default");
    push.optIn.mockResolvedValue("unavailable");
    // Tap 1 waits on the push service, then asks; taps 2 and 3 ask at once, and each question is closed.
    for (const tap of [1, 2, 3]) {
      await expect(requestPushPermission()).resolves.toEqual({
        permission: "default",
        subscribed: false,
      });
      expect(ask, `tap ${tap}`).toHaveBeenCalledTimes(tap);
      // Never a second wait on a push service already found out of reach.
      expect(push.optIn, `tap ${tap}`).toHaveBeenCalledTimes(1);
    }
  });

  describe("a browser that will not ask so long after the tap (Safari)", () => {
    /** Answers "denied" at once, without asking, and leaves the permission as it was. */
    function refusesToAsk() {
      ask.mockImplementation(async () => "denied");
    }

    it("is not taken at its word: nobody was asked, so nothing is blocked", async () => {
      browser("default");
      refusesToAsk();
      push.optIn.mockResolvedValue("unavailable");
      await expect(requestPushPermission()).resolves.toEqual({
        // "denied" here would tell the member alerts are blocked, with nothing in their settings to change.
        permission: "default",
        subscribed: false,
      });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(push.optIn).toHaveBeenCalledTimes(1);
    });

    it("is asked first on the next tap, while that tap still counts", async () => {
      browser("default");
      refusesToAsk();
      push.optIn.mockResolvedValue("unavailable");
      await requestPushPermission();
      expect(g.window!.__openrunAskBrowserDirectly).toBe(true);

      let optInsBeforeTheQuestion = -1;
      ask.mockImplementation(async () => {
        optInsBeforeTheQuestion = push.optIn.mock.calls.length;
        g.window!.Notification.permission = "granted";
        return "granted";
      });
      push.optIn.mockResolvedValueOnce("subscribed");
      await expect(requestPushPermission()).resolves.toEqual({
        permission: "granted",
        subscribed: true,
      });
      expect(optInsBeforeTheQuestion).toBe(1);
    });

    it("still reports a real no as blocked", async () => {
      // The member was asked and refused: the browser holds "denied" afterwards.
      browser("default", "denied");
      push.optIn.mockResolvedValue("unavailable");
      await expect(requestPushPermission()).resolves.toEqual({
        permission: "denied",
        subscribed: false,
      });
    });
  });

  it("goes by what the browser holds when its question gives no usable answer", async () => {
    // An old browser that answers through a callback: the call itself returns nothing.
    browser("default");
    ask.mockImplementation(async () => {
      g.window!.Notification.permission = "granted";
      return undefined;
    });
    push.optIn.mockResolvedValueOnce("unavailable").mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    // A question that throws: nothing was granted.
    browser("default");
    ask.mockImplementation(async () => {
      throw new Error("not allowed here");
    });
    push.optIn.mockReset();
    push.optIn.mockResolvedValue("unavailable");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "default",
      subscribed: false,
    });
    expect(push.optIn).toHaveBeenCalledTimes(1);
  });

  it("does not skip the push service on the next tap when the browser simply answered", async () => {
    browser("default", "denied");
    push.optIn.mockResolvedValue("unavailable");
    await requestPushPermission();
    expect(g.window!.__openrunAskBrowserDirectly).toBeFalsy();
  });

  it("does not call a broken-off opt-in out of reach: the Alerts tab can try it again", async () => {
    browser("granted");
    push.optIn.mockResolvedValue("failed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
    });
  });

  it("asks the browser itself when the push SDK throws", async () => {
    browser("default", "granted");
    push.optIn.mockRejectedValueOnce(new Error("blocked by a content blocker"));
    push.optIn.mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("does not call an allowed browser a subscription when the opt-in keeps failing", async () => {
    browser("default");
    // Allowed in the SDK's own question, but no subscription came of it, twice.
    push.optIn.mockImplementation(sdkAsks("granted", "not_subscribed"));
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
    });
    // Already answered, so the browser is not asked again; only the subscription is retried.
    expect(ask).not.toHaveBeenCalled();
    expect(push.optIn).toHaveBeenCalledTimes(2);
  });

  it("does not wait a second time on a push service that did not finish after the member's yes", async () => {
    browser("default");
    // The SDK's question was answered with yes; the push service then used up the time it has after an answer.
    push.optIn.mockImplementation(async () => {
      g.window!.Notification.permission = "granted";
      return "unavailable";
    });
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
      unreachable: true,
    });
    // One opt-in, one wait: not the same wait again on the same service.
    expect(push.optIn).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    // The SDK did run: the next tap is not made to ask the browser before it.
    expect(g.window!.__openrunAskBrowserDirectly).toBeFalsy();
  });

  it("tries the subscription once more when the opt-in broke off after the member's yes", async () => {
    browser("default");
    push.optIn
      .mockImplementationOnce(async () => {
        g.window!.Notification.permission = "granted";
        return "failed";
      })
      .mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    expect(push.optIn).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
  });

  it("counts a retry that succeeds once the browser allows push", async () => {
    browser("default", "granted");
    push.optIn.mockResolvedValueOnce("unavailable").mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
    browser("default");
    push.optIn.mockReset();
    push.optIn
      .mockImplementationOnce(sdkAsks("granted", "not_subscribed"))
      .mockResolvedValueOnce("subscribed");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: true,
    });
  });

  it("waits for the subscription when the browser already allows push", async () => {
    browser("granted");
    push.optIn.mockRejectedValue(new Error("blocked by a content blocker"));
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "granted",
      subscribed: false,
      unreachable: true,
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it("does not try to subscribe when the user says no or the browser blocks push", async () => {
    // Refused in the question this code raised itself.
    browser("default", "denied");
    push.optIn.mockResolvedValue("unavailable");
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "denied",
      subscribed: false,
    });
    expect(push.optIn).toHaveBeenCalledTimes(1);
    // Refused in the SDK's question.
    browser("default");
    push.optIn.mockReset();
    push.optIn.mockImplementation(sdkAsks("denied", "not_subscribed"));
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "denied",
      subscribed: false,
    });
    expect(ask).not.toHaveBeenCalled();
    expect(push.optIn).toHaveBeenCalledTimes(1);
    // Blocked before the tap.
    browser("denied");
    push.optIn.mockClear();
    await expect(requestPushPermission()).resolves.toEqual({
      permission: "denied",
      subscribed: false,
    });
    expect(push.optIn).not.toHaveBeenCalled();
  });
});

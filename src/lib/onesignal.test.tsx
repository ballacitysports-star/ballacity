// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const env = vi.hoisted(() => ({
  user: null as null | { id: string; app_metadata?: { managed?: boolean } },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@/lib/deep-links", () => ({ openDeepLink: vi.fn() }));

import {
  devicePushSubscriptionState,
  isOneSignalSubscribed,
  logoutOneSignal,
  optInOneSignalPush,
  optInOneSignalPushOutcome,
  PUSH_ANSWER_DEADLINE_MS,
  PUSH_OPT_IN_DEADLINE_MS,
  PUSH_SDK_START_DEADLINE_MS,
  useOneSignal,
} from "./onesignal";

function Host() {
  useOneSignal();
  return null;
}

function fakeSdk() {
  return {
    init: vi.fn(async () => {}),
    login: vi.fn(async (_id: string): Promise<void> => {}),
    logout: vi.fn(async () => {}),
    Notifications: {
      addEventListener: vi.fn(),
      // The SDK's call that registers the device. Newer SDKs answer whether they could; older ones answer nothing.
      requestPermission: vi.fn(async (): Promise<boolean | void> => {}),
    },
    Slidedown: { promptPush: vi.fn(async () => {}), promptPushCategories: vi.fn(async () => {}) },
    User: {
      PushSubscription: {
        optedIn: false,
        // The subscription's id. An older SDK shows its own "local-..." one until its service has registered it.
        id: undefined as string | null | undefined,
        optIn: vi.fn(async () => {}),
      },
    },
  };
}

/**
 * What the browser says of its own push subscriptions. jsdom has no service workers, which is a browser that
 * cannot tell: `held` gives it one registration, with a push subscription or without.
 */
function browserPush(held: boolean | "throws" | "none") {
  const getSubscription = vi.fn(async () =>
    held === true ? { endpoint: "https://push/1" } : null,
  );
  const getRegistrations = vi.fn(async () => {
    if (held === "throws") throw new Error("not allowed here");
    return held === "none" ? [] : [{ pushManager: { getSubscription } }];
  });
  Object.defineProperty(window.navigator, "serviceWorker", {
    value: { getRegistrations },
    configurable: true,
  });
  Object.defineProperty(window, "PushManager", { value: function () {}, configurable: true });
  return { getRegistrations, getSubscription };
}
function noBrowserPush() {
  delete (window.navigator as { serviceWorker?: unknown }).serviceWorker;
  delete (window as { PushManager?: unknown }).PushManager;
  delete (window as { safari?: unknown }).safari;
}

/** Lets the hook's script "load", then runs what it queued for the SDK, as the real SDK does. */
async function runSdk(sdk: ReturnType<typeof fakeSdk>) {
  const script = document.head.querySelector<HTMLScriptElement>('script[src*="OneSignalSDK"]');
  expect(script, "the hook loads the SDK").not.toBeNull();
  script!.onload?.(new Event("load"));
  await Promise.resolve();
  await Promise.resolve();
  const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
  for (const job of queued) await job(sdk);
}

beforeEach(() => {
  document.head.querySelectorAll('script[src*="OneSignalSDK"]').forEach((s) => s.remove());
  window.OneSignalDeferred = undefined;
  window.__openrunOneSignalLoaded = undefined;
  window.__openrunOneSignalInited = undefined;
  (window as unknown as { __openrunOneSignalClickBound?: boolean }).__openrunOneSignalClickBound =
    undefined;
  window.__openrunOneSignalMember = undefined;
  window.__openrunOneSignalLinked = undefined;
  window.__openrunOneSignalOptIn = undefined;
  noBrowserPush();
  // The browser has not been asked yet: the state in which signing in used to raise the pop-up.
  Object.defineProperty(window, "Notification", {
    value: { permission: "default", requestPermission: vi.fn(async () => "default") },
    configurable: true,
    writable: true,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useOneSignal", () => {
  it("sets the device up for the signed-in member without raising a permission pop-up", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    const sdk = fakeSdk();
    await runSdk(sdk);

    // Delivery still works: the SDK is initialized and the device is tied to the member.
    expect(sdk.init).toHaveBeenCalledTimes(1);
    expect(sdk.login).toHaveBeenCalledWith("user-1");
    expect(window.__openrunOneSignalInited).toBe(true);
    // Nobody is asked just for signing in: the offer after a first success, and the Alerts tab, do the asking.
    expect(sdk.Slidedown.promptPush).not.toHaveBeenCalled();
    expect(sdk.Slidedown.promptPushCategories).not.toHaveBeenCalled();
    expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
    expect(window.Notification.requestPermission).not.toHaveBeenCalled();
  });

  it("leaves the guardian's device alone in a managed child's session", () => {
    env.user = { id: "child-1", app_metadata: { managed: true } };
    render(<Host />);
    expect(document.head.querySelector('script[src*="OneSignalSDK"]')).toBeNull();
  });

  it("does nothing while signed out", () => {
    env.user = null;
    render(<Host />);
    expect(document.head.querySelector('script[src*="OneSignalSDK"]')).toBeNull();
  });

  it("has no automatic prompt anywhere in the module", () => {
    const source = readFileSync(resolve(process.cwd(), "src/lib/onesignal.ts"), "utf8");
    expect(source).not.toMatch(/Slidedown/);
    expect(source).not.toMatch(/promptOptions|autoPrompt/);
    // The one deliberate opt-in is the function the app's own "Turn on" buttons call.
    expect(source.match(/PushSubscription\.optIn\(\)/g)).toHaveLength(1);
    expect(source).toMatch(/export async function optInOneSignalPush/);
  });
});

/**
 * Alerts are sent to a member, so the device has to be tied to one. Signing in does that; where it could not (the
 * SDK blocked or lost at that moment), a subscription made by a later "Turn on" would belong to nobody.
 */
describe("the member a later Turn on ties the device to", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  const scripts = () =>
    Array.from(document.head.querySelectorAll<HTMLScriptElement>('script[src*="OneSignalSDK"]'));
  const optedInBy = (sdk: ReturnType<typeof fakeSdk>) => {
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      sdk.User.PushSubscription.optedIn = true;
    });
  };
  /** A tap on "Turn on": loads the SDK if it still has to be, then runs the job the tap queued. */
  async function turnOn(sdk: ReturnType<typeof fakeSdk>) {
    const before = (window.OneSignalDeferred ?? []).length;
    const pending = optInOneSignalPushOutcome();
    if (!window.__openrunOneSignalLoaded) scripts().at(-1)!.onload?.(new Event("load"));
    await Promise.resolve();
    await Promise.resolve();
    const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
    for (const job of queued.slice(before)) await job(sdk);
    return pending;
  }
  /** Signing in with the SDK's script blocked or lost. */
  async function signInWithoutTheSdk(id: string) {
    env.user = { id, app_metadata: {} };
    const view = render(<Host />);
    scripts().at(-1)!.onerror?.(new Event("error"));
    await Promise.resolve();
    await Promise.resolve();
    return view;
  }

  it("is tied by Turn on when signing in could not reach the push service", async () => {
    await signInWithoutTheSdk("user-1");
    expect(window.__openrunOneSignalLinked).toBeUndefined();
    const sdk = fakeSdk();
    optedInBy(sdk);
    await expect(turnOn(sdk)).resolves.toBe("subscribed");
    expect(sdk.login).toHaveBeenCalledTimes(1);
    expect(sdk.login).toHaveBeenCalledWith("user-1");
    // After the opt-in, never alongside it: the SDK then moves the subscription it just made over to the member.
    expect(sdk.login.mock.invocationCallOrder[0]).toBeGreaterThan(
      sdk.User.PushSubscription.optIn.mock.invocationCallOrder[0],
    );
    await Promise.resolve();
    expect(window.__openrunOneSignalLinked).toBe("user-1");
    // The next tap has nothing left to tie.
    await turnOn(sdk);
    expect(sdk.login).toHaveBeenCalledTimes(1);
  });

  it("is not told to the SDK again when signing in already did", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    const sdk = fakeSdk();
    await runSdk(sdk);
    expect(sdk.login).toHaveBeenCalledTimes(1);
    expect(window.__openrunOneSignalLinked).toBe("user-1");
    await expect(turnOn(sdk)).resolves.toBe("not_subscribed");
    expect(sdk.login).toHaveBeenCalledTimes(1);
  });

  it("does not keep the tap waiting for it, nor break the tap when it fails", async () => {
    await signInWithoutTheSdk("user-1");
    const slow = fakeSdk();
    optedInBy(slow);
    // It talks to the push service: the tap has its answer without it.
    slow.login = vi.fn(() => new Promise<void>(() => undefined));
    await expect(turnOn(slow)).resolves.toBe("subscribed");
    expect(slow.login).toHaveBeenCalledTimes(1);
    expect(window.__openrunOneSignalLinked).toBeUndefined();

    const failing = fakeSdk();
    optedInBy(failing);
    failing.login = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(turnOn(failing)).resolves.toBe("subscribed");
    const broken = fakeSdk();
    optedInBy(broken);
    broken.login = vi.fn(() => {
      throw new Error("not ready");
    });
    await expect(turnOn(broken)).resolves.toBe("subscribed");
    await Promise.resolve();
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });

  it("is tied even when the opt-in itself breaks off: the SDK is set up by then", async () => {
    await signInWithoutTheSdk("user-1");
    const sdk = fakeSdk();
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      throw new Error("broke off");
    });
    await expect(turnOn(sdk)).resolves.toBe("failed");
    expect(sdk.login).toHaveBeenCalledWith("user-1");
  });

  it("is never a managed child: the device stays the guardian's", async () => {
    env.user = { id: "child-1", app_metadata: { managed: true } };
    render(<Host />);
    expect(window.__openrunOneSignalMember).toBeUndefined();
    const sdk = fakeSdk();
    optedInBy(sdk);
    const pending = optInOneSignalPushOutcome();
    scripts().at(-1)!.onload?.(new Event("load"));
    await Promise.resolve();
    await Promise.resolve();
    for (const job of (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>) {
      await job(sdk);
    }
    await pending;
    expect(sdk.login).not.toHaveBeenCalled();
  });

  it("is forgotten as soon as they sign out, before the session itself has ended", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    await runSdk(fakeSdk());
    expect(window.__openrunOneSignalMember).toBe("user-1");
    expect(window.__openrunOneSignalLinked).toBe("user-1");
    // Signing out tells the push SDK first. The session ends a network request later: until then the hook still
    // has the member signed in.
    await logoutOneSignal();
    expect(window.__openrunOneSignalMember).toBeUndefined();
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });

  it("is forgotten when the session ends without a sign-out on this page", () => {
    env.user = { id: "user-1", app_metadata: {} };
    const view = render(<Host />);
    expect(window.__openrunOneSignalMember).toBe("user-1");
    env.user = null;
    view.rerender(<Host />);
    expect(window.__openrunOneSignalMember).toBeUndefined();
  });

  it("is not tied again by an opt-in that ends while they are signing out", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    const sdk = fakeSdk();
    await runSdk(sdk);
    expect(sdk.login).toHaveBeenCalledTimes(1);
    // "Turn on", with the push service slow to register the device.
    let registered!: () => void;
    sdk.User.PushSubscription.optIn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          registered = () => {
            sdk.User.PushSubscription.optedIn = true;
            resolve();
          };
        }),
    );
    const before = (window.OneSignalDeferred ?? []).length;
    const pending = optInOneSignalPushOutcome();
    await Promise.resolve();
    await Promise.resolve();
    const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
    const running = queued.slice(before).map((job) => job(sdk));
    await Promise.resolve();
    expect(sdk.User.PushSubscription.optIn).toHaveBeenCalledTimes(1);

    // They sign out meanwhile, on a shared device perhaps. The hook still has them signed in.
    await logoutOneSignal();
    registered();
    await Promise.all(running);
    await expect(pending).resolves.toBe("subscribed");
    await Promise.resolve();
    // The SDK was told they left, and is not told they are back.
    expect(sdk.login).toHaveBeenCalledTimes(1);
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });

  it("is not tied when they sign out while the push SDK is still loading", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    await logoutOneSignal();
    const sdk = fakeSdk();
    await runSdk(sdk);
    expect(sdk.logout).toHaveBeenCalledTimes(1);
    expect(sdk.login).not.toHaveBeenCalled();
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });

  it("is whoever is signed in once the push SDK has loaded, not someone who signed in before them", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    const view = render(<Host />);
    env.user = { id: "user-2", app_metadata: {} };
    view.rerender(<Host />);
    expect(window.__openrunOneSignalMember).toBe("user-2");
    const sdk = fakeSdk();
    scripts().forEach((script) => script.onload?.(new Event("load")));
    await Promise.resolve();
    await Promise.resolve();
    for (const job of (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>) {
      await job(sdk);
    }
    expect(sdk.login.mock.calls).toEqual([["user-2"]]);
    expect(window.__openrunOneSignalLinked).toBe("user-2");
  });

  it("is not recorded as tied when they sign out while signing in is still telling the SDK", async () => {
    env.user = { id: "user-1", app_metadata: {} };
    render(<Host />);
    const sdk = fakeSdk();
    let answer!: () => void;
    sdk.login = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    scripts().at(-1)!.onload?.(new Event("load"));
    await Promise.resolve();
    await Promise.resolve();
    const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
    const running = queued.map((job) => job(sdk));
    await vi.waitFor(() => expect(sdk.login).toHaveBeenCalledTimes(1));
    await logoutOneSignal();
    answer();
    await Promise.all(running);
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });

  it("is not tied by an opt-in that was given up on before it began", async () => {
    vi.useFakeTimers();
    try {
      await signInWithoutTheSdk("user-1");
      const sdk = fakeSdk();
      let finishSetUp!: () => void;
      sdk.init = vi.fn(() => new Promise<void>((resolve) => (finishSetUp = resolve)));
      const before = (window.OneSignalDeferred ?? []).length;
      const pending = optInOneSignalPushOutcome();
      scripts().at(-1)!.onload?.(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
      const running = queued.slice(before).map((job) => job(sdk));
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS);
      await expect(pending).resolves.toBe("unavailable");
      // The set-up turns up after all. Nothing was opted in, so there is nothing of the member's to tie, and a
      // tie now could run alongside the opt-in of the tap's next step.
      finishSetUp();
      await Promise.all(running);
      await vi.advanceTimersByTimeAsync(0);
      expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
      expect(sdk.login).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not recorded as tied when the member signed out before the SDK answered", async () => {
    const view = await signInWithoutTheSdk("user-1");
    const sdk = fakeSdk();
    optedInBy(sdk);
    let answer!: () => void;
    sdk.login = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    await turnOn(sdk);
    env.user = null;
    view.rerender(<Host />);
    answer();
    await Promise.resolve();
    await Promise.resolve();
    expect(window.__openrunOneSignalLinked).toBeUndefined();
  });
});

/**
 * The opt-in behind every "Turn on". Its answer says more than yes or no: whether the SDK ran at all decides if the
 * browser has already been asked (requestPushPermission then never asks a second time in the same tap).
 */
describe("optInOneSignalPushOutcome", () => {
  /** Starts the opt-in, lets the SDK script load or fail, and runs what was queued for the SDK. */
  async function optIn(
    sdk: ReturnType<typeof fakeSdk> | null,
    call: () => Promise<unknown> = optInOneSignalPushOutcome,
  ) {
    const pending = call();
    const script = document.head.querySelector<HTMLScriptElement>('script[src*="OneSignalSDK"]');
    expect(script, "the opt-in loads the SDK").not.toBeNull();
    if (!sdk) {
      script!.onerror?.(new Event("error"));
      return pending;
    }
    script!.onload?.(new Event("load"));
    await Promise.resolve();
    await Promise.resolve();
    const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
    for (const job of queued) await job(sdk);
    return pending;
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("says subscribed when the opt-in leaves the device opted in", async () => {
    const sdk = fakeSdk();
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      sdk.User.PushSubscription.optedIn = true;
    });
    await expect(optIn(sdk)).resolves.toBe("subscribed");
    expect(sdk.init).toHaveBeenCalledTimes(1);
    expect(sdk.User.PushSubscription.optIn).toHaveBeenCalledTimes(1);
  });

  it("says not subscribed when the SDK ran its opt-in and the device has no subscription", async () => {
    // What a member who closes the browser's question leaves behind: the SDK asked, nothing was granted.
    const sdk = fakeSdk();
    await expect(optIn(sdk)).resolves.toBe("not_subscribed");
    expect(sdk.User.PushSubscription.optIn).toHaveBeenCalledTimes(1);
  });

  it("leaves the registering to the SDK's opt-in where the browser has still to be asked", async () => {
    // That opt-in asks the browser and registers the device on a yes. The SDK's other call would ask as well.
    const sdk = fakeSdk();
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      (window.Notification as unknown as { permission: string }).permission = "granted";
      sdk.User.PushSubscription.optedIn = true;
    });
    await expect(optIn(sdk)).resolves.toBe("subscribed");
    expect(sdk.Notifications.requestPermission).not.toHaveBeenCalled();
  });

  describe("where the browser already allows alerts: the SDK's opt-in only records the choice", () => {
    beforeEach(() => {
      (window.Notification as unknown as { permission: string }).permission = "granted";
    });

    /** The SDK as it is then: its opt-in notes the choice and reads as opted in. Nothing is registered. */
    function recordingSdk() {
      const sdk = fakeSdk();
      sdk.User.PushSubscription.optIn = vi.fn(async () => {
        sdk.User.PushSubscription.optedIn = true;
      });
      return sdk;
    }

    it("has the SDK register the device, once the choice is recorded", async () => {
      const sdk = recordingSdk();
      const browser = browserPush(false);
      // Registering is what gives the browser its push subscription.
      sdk.Notifications.requestPermission = vi.fn(async () => {
        browser.getSubscription.mockResolvedValue({ endpoint: "https://push/1" });
      });
      await expect(optIn(sdk)).resolves.toBe("subscribed");
      expect(sdk.Notifications.requestPermission).toHaveBeenCalledTimes(1);
      expect(sdk.Notifications.requestPermission.mock.invocationCallOrder[0]).toBeGreaterThan(
        sdk.User.PushSubscription.optIn.mock.invocationCallOrder[0],
      );
    });

    it("does not say alerts are on when the device could not be registered", async () => {
      // The SDK reads as opted in all the same: the choice is recorded and the browser allows alerts.
      const sdk = recordingSdk();
      browserPush(false);
      await expect(optIn(sdk)).resolves.toBe("not_subscribed");
      expect(sdk.User.PushSubscription.optedIn).toBe(true);
    });

    it("does not say alerts are on when the browser has no service worker of the app's at all", async () => {
      const sdk = recordingSdk();
      browserPush("none");
      await expect(optIn(sdk)).resolves.toBe("not_subscribed");
    });

    it("does not say alerts are on when a newer SDK answers that it could not register", async () => {
      const sdk = recordingSdk();
      sdk.Notifications.requestPermission = vi.fn(async () => false);
      await expect(optIn(sdk)).resolves.toBe("not_subscribed");
    });

    it("says alerts are on when a newer SDK answers that it registered the device", async () => {
      const sdk = recordingSdk();
      sdk.Notifications.requestPermission = vi.fn(async () => true);
      browserPush(true);
      await expect(optIn(sdk)).resolves.toBe("subscribed");
    });

    it("goes by what the browser holds, not by an SDK that has not caught up with the member's yes", async () => {
      // Another open copy of BallaCity took the yes first: an older SDK goes on reading "not opted in" on this
      // page until it is loaded again, with the device registered and alerts arriving.
      const sdk = fakeSdk();
      browserPush(true);
      await expect(optIn(sdk)).resolves.toBe("subscribed");
      expect(sdk.User.PushSubscription.optedIn).toBe(false);
    });

    it("does not say alerts are on when the push service has not registered what the browser holds", async () => {
      const sdk = recordingSdk();
      browserPush(true);
      // The browser made its subscription and the push service never took it: the SDK still shows its own id.
      sdk.User.PushSubscription.id = "local-6f1c0a52";
      await expect(optIn(sdk)).resolves.toBe("not_subscribed");
      // The push service's own id.
      sdk.User.PushSubscription.id = "6f1c0a52-7d0e-4c55-9d0b-2f4f6a1b9c3e";
      await expect(optIn(sdk)).resolves.toBe("subscribed");
    });

    it("goes by the SDK where the browser cannot say what it holds", async () => {
      // No service workers or no Push API (jsdom, like an old browser).
      await expect(optIn(recordingSdk())).resolves.toBe("subscribed");
      // The SDK's word is all there is then, for a no as well.
      await expect(optIn(fakeSdk())).resolves.toBe("not_subscribed");
      // It would not say.
      browserPush("throws");
      await expect(optIn(recordingSdk())).resolves.toBe("subscribed");
      // Safari on a Mac has an older push of its own, which the SDK may be using: a subscription made that way is
      // not among the Push API's.
      const browser = browserPush(false);
      (window as { safari?: unknown }).safari = { pushNotification: {} };
      await expect(optIn(recordingSdk())).resolves.toBe("subscribed");
      expect(browser.getRegistrations).not.toHaveBeenCalled();
    });

    it("says failed when the registering breaks off", async () => {
      const sdk = recordingSdk();
      sdk.Notifications.requestPermission = vi.fn(async () => {
        throw new Error("no worker");
      });
      await expect(optIn(sdk)).resolves.toBe("failed");
    });
  });

  it("says unavailable when the SDK cannot be loaded: nothing has asked the browser", async () => {
    await expect(optIn(null)).resolves.toBe("unavailable");
  });

  it("says failed when the opt-in itself breaks off: it may have asked the browser first", async () => {
    // The opt-in is what puts the browser's question up. One that asks and then throws must not read as "nothing
    // has asked yet", or the caller would raise the question a second time in the same tap.
    const sdk = fakeSdk();
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      throw new Error("permission was not granted");
    });
    await expect(optIn(sdk)).resolves.toBe("failed");
  });

  it("says unavailable when the SDK cannot be set up: its opt-in never started", async () => {
    const failing = fakeSdk();
    failing.init = vi.fn(async () => {
      throw new Error("wrong site");
    });
    window.__openrunOneSignalInited = undefined;
    await expect(optIn(failing)).resolves.toBe("unavailable");
    expect(failing.User.PushSubscription.optIn).not.toHaveBeenCalled();
  });

  describe("when the SDK's script loads but the SDK never starts", () => {
    // A later file of the SDK blocked or lost: the script tag reports "loaded" and nothing ever runs what was
    // queued. A tap must not wait on that for good.
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts the opt-in and lets the script "load" without anything running the queue. */
    async function startWithAnSdkThatNeverRuns() {
      let answer: string | undefined;
      void optInOneSignalPushOutcome().then((a) => {
        answer = a;
      });
      const script = document.head.querySelector<HTMLScriptElement>('script[src*="OneSignalSDK"]');
      script!.onload?.(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      return { answer: () => answer };
    }

    it("says unavailable once the wait is over, not before", async () => {
      const opt = await startWithAnSdkThatNeverRuns();
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS - 1);
      expect(opt.answer()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(opt.answer()).toBe("unavailable");
    });

    it("never runs the opt-in it gave up on, however late the SDK turns up", async () => {
      // Run late, it would put the browser's question up long after the tap, or a second time.
      const opt = await startWithAnSdkThatNeverRuns();
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS);
      expect(opt.answer()).toBe("unavailable");
      const sdk = fakeSdk();
      const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
      expect(queued).toHaveLength(1);
      for (const job of queued) await job(sdk);
      expect(sdk.init).not.toHaveBeenCalled();
      expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
    });

    it("does not give up, at that limit, on an opt-in that has started: the member may still be answering the browser", async () => {
      let answer: string | undefined;
      void optInOneSignalPushOutcome().then((a) => {
        answer = a;
      });
      const script = document.head.querySelector<HTMLScriptElement>('script[src*="OneSignalSDK"]');
      script!.onload?.(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      const sdk = fakeSdk();
      let answerTheQuestion!: () => void;
      sdk.User.PushSubscription.optIn = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            answerTheQuestion = () => {
              sdk.User.PushSubscription.optedIn = true;
              resolve();
            };
          }),
      );
      const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
      const running = queued.map((job) => job(sdk));
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS * 5);
      expect(answer).toBeUndefined();
      answerTheQuestion();
      await Promise.all(running);
      await vi.advanceTimersByTimeAsync(0);
      expect(answer).toBe("subscribed");
    });
  });

  describe("limits on every wait, so a tap never stays busy for good", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts the opt-in, lets the script load, and starts what was queued on `sdk` without waiting for it. */
    async function start(sdk: ReturnType<typeof fakeSdk>) {
      let answer: string | undefined;
      void optInOneSignalPushOutcome().then((a) => {
        answer = a;
      });
      const script = document.head.querySelector<HTMLScriptElement>('script[src*="OneSignalSDK"]');
      script!.onload?.(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
      const running = queued.map((job) => job(sdk));
      await vi.advanceTimersByTimeAsync(0);
      return { answer: () => answer, running };
    }
    const never = () => new Promise<void>(() => undefined);
    const browserAllows = () => {
      (window.Notification as unknown as { permission: string }).permission = "granted";
    };

    it("asks within the time a tap counts for in a browser that only asks during one", () => {
      // Safari: five seconds. Given up on later than that, the browser could not be asked in the same tap.
      expect(PUSH_SDK_START_DEADLINE_MS).toBeLessThan(5_000);
    });

    it("counts a set-up that never finishes as out of reach, and never asks once it finishes late", async () => {
      const sdk = fakeSdk();
      let finishSetUp!: () => void;
      sdk.init = vi.fn(() => new Promise<void>((resolve) => (finishSetUp = resolve)));
      const opt = await start(sdk);
      expect(sdk.init).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS - 1);
      expect(opt.answer()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      // Nothing has asked the browser, so the caller may ask it directly.
      expect(opt.answer()).toBe("unavailable");
      // The set-up turns up after all: the opt-in, which could put the question up a second time, never runs.
      finishSetUp();
      await Promise.all(opt.running);
      expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
    });

    it("stops waiting, after a minute more, on an opt-in that started and never asked or ended", async () => {
      // A push service that takes the call without being set up: no question, no answer, no error.
      const sdk = fakeSdk();
      sdk.User.PushSubscription.optIn = vi.fn(never);
      const opt = await start(sdk);
      expect(sdk.User.PushSubscription.optIn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS + PUSH_ANSWER_DEADLINE_MS - 1);
      expect(opt.answer()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      // "failed", not "unavailable": its question may be on screen, so the caller must not ask again in this tap.
      expect(opt.answer()).toBe("failed");
    });

    it("gives a member a minute, not seconds, to answer the browser's question", () => {
      expect(PUSH_ANSWER_DEADLINE_MS).toBeGreaterThanOrEqual(60_000);
    });

    describe("once the browser already allows alerts: no question can be waiting", () => {
      it("gives up on an opt-in that does not finish, as the push service out of reach", async () => {
        browserAllows();
        const sdk = fakeSdk();
        sdk.User.PushSubscription.optIn = vi.fn(never);
        const opt = await start(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS - 1);
        expect(opt.answer()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(opt.answer()).toBe("unavailable");
      });

      it("gives up on a set-up that does not finish, and never opts in once it finishes late", async () => {
        browserAllows();
        const sdk = fakeSdk();
        let finishSetUp!: () => void;
        sdk.init = vi.fn(() => new Promise<void>((resolve) => (finishSetUp = resolve)));
        const opt = await start(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS);
        expect(opt.answer()).toBe("unavailable");
        finishSetUp();
        await Promise.all(opt.running);
        expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
      });

      it("gives a slow start the whole limit, not the short one kept for the question", async () => {
        browserAllows();
        let answer: string | undefined;
        void optInOneSignalPushOutcome().then((a) => {
          answer = a;
        });
        const script = document.head.querySelector<HTMLScriptElement>(
          'script[src*="OneSignalSDK"]',
        );
        script!.onload?.(new Event("load"));
        await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS + 1);
        expect(answer).toBeUndefined();
        // The SDK turns up now, inside the limit, and the subscription is made.
        const sdk = fakeSdk();
        sdk.User.PushSubscription.optIn = vi.fn(async () => {
          sdk.User.PushSubscription.optedIn = true;
        });
        const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
        for (const job of queued) await job(sdk);
        await vi.advanceTimersByTimeAsync(0);
        expect(answer).toBe("subscribed");
      });

      it("still tells an opt-in that broke off from one that could not run", async () => {
        browserAllows();
        const sdk = fakeSdk();
        sdk.User.PushSubscription.optIn = vi.fn(async () => {
          throw new Error("subscription refused");
        });
        const opt = await start(sdk);
        await Promise.all(opt.running);
        await vi.advanceTimersByTimeAsync(0);
        expect(opt.answer()).toBe("failed");
      });
    });

    describe("once the member has said yes to the browser's question", () => {
      // Nothing waits for the member any more: what is left is the push service making the subscription.
      it("gives the push service ten seconds more, then counts it as out of reach", async () => {
        const sdk = fakeSdk();
        sdk.User.PushSubscription.optIn = vi.fn(never);
        const opt = await start(sdk);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(opt.answer()).toBeUndefined();
        // Allow, twenty seconds in. The registering that follows never ends.
        browserAllows();
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS - 1);
        expect(opt.answer()).toBeUndefined();
        // The answer is looked for more than once a second.
        await vi.advanceTimersByTimeAsync(1_000);
        // Not "failed": that would read as a question that may still be up.
        expect(opt.answer()).toBe("unavailable");
        expect(vi.getTimerCount()).toBe(0);
      });

      it("ends as subscribed when the push service finishes inside that time", async () => {
        const sdk = fakeSdk();
        let finish!: () => void;
        sdk.User.PushSubscription.optIn = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finish = () => {
                sdk.User.PushSubscription.optedIn = true;
                resolve();
              };
            }),
        );
        const opt = await start(sdk);
        await vi.advanceTimersByTimeAsync(20_000);
        browserAllows();
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS - 2_000);
        finish();
        await Promise.all(opt.running);
        await vi.advanceTimersByTimeAsync(0);
        expect(opt.answer()).toBe("subscribed");
        expect(vi.getTimerCount()).toBe(0);
      });

      it("does not cut that time short for a yes that comes as the minute runs out", async () => {
        const sdk = fakeSdk();
        sdk.User.PushSubscription.optIn = vi.fn(never);
        const opt = await start(sdk);
        const minute = PUSH_SDK_START_DEADLINE_MS + PUSH_ANSWER_DEADLINE_MS;
        await vi.advanceTimersByTimeAsync(minute - 100);
        browserAllows();
        await vi.advanceTimersByTimeAsync(100);
        expect(opt.answer()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS - 1);
        expect(opt.answer()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(opt.answer()).toBe("unavailable");
      });

      it("still gives up on a set-up that is not ready in time when alerts come to be allowed meanwhile", async () => {
        // The short limit before the opt-in applies as ever, and the opt-in never runs late.
        const sdk = fakeSdk();
        let finishSetUp!: () => void;
        sdk.init = vi.fn(() => new Promise<void>((resolve) => (finishSetUp = resolve)));
        const opt = await start(sdk);
        await vi.advanceTimersByTimeAsync(1_000);
        browserAllows();
        await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS - 1_000);
        expect(opt.answer()).toBe("unavailable");
        finishSetUp();
        await Promise.all(opt.running);
        expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    describe("with an opt-in of an earlier tap still out", () => {
      // A tap that was given up on leaves its opt-in running. The SDK registers one device at a time, and answers
      // a second call at once with nothing done.

      /** A tap on "Turn on": starts the opt-in and starts only what this tap queued for the SDK. */
      async function tap(sdk: ReturnType<typeof fakeSdk>) {
        let answer: string | undefined;
        const before = (window.OneSignalDeferred ?? []).length;
        void optInOneSignalPushOutcome().then((a) => {
          answer = a;
        });
        if (!window.__openrunOneSignalLoaded) {
          const script = document.head.querySelector<HTMLScriptElement>(
            'script[src*="OneSignalSDK"]',
          );
          script!.onload?.(new Event("load"));
        }
        await vi.advanceTimersByTimeAsync(0);
        const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
        const running = queued.slice(before).map((job) => job(sdk));
        await vi.advanceTimersByTimeAsync(0);
        return { answer: () => answer, running };
      }

      it("waits its turn where the browser allows alerts, then finds the device registered", async () => {
        browserAllows();
        const browser = browserPush(false);
        const sdk = fakeSdk();
        let answerOfTheService!: () => void;
        const service = new Promise<void>((resolve) => {
          answerOfTheService = resolve;
        });
        let registering = false;
        sdk.Notifications.requestPermission = vi.fn(async () => {
          if (registering) return;
          registering = true;
          await service;
          registering = false;
          browser.getSubscription.mockResolvedValue({ endpoint: "https://push/1" });
        });
        const first = await tap(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS);
        expect(first.answer()).toBe("unavailable");

        // The member taps again while the first registration is still out.
        const second = await tap(sdk);
        await vi.advanceTimersByTimeAsync(1_000);
        // Not "not subscribed" at once, which is what the SDK's instant answer would come to.
        expect(second.answer()).toBeUndefined();
        expect(sdk.Notifications.requestPermission).toHaveBeenCalledTimes(1);

        answerOfTheService();
        await Promise.all([...first.running, ...second.running]);
        await vi.advanceTimersByTimeAsync(0);
        expect(second.answer()).toBe("subscribed");
      });

      it("counts the push service as out of reach when the earlier one never ends", async () => {
        browserAllows();
        browserPush(false);
        const sdk = fakeSdk();
        sdk.Notifications.requestPermission = vi.fn(never);
        const first = await tap(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS);
        expect(first.answer()).toBe("unavailable");

        const second = await tap(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_OPT_IN_DEADLINE_MS - 1);
        expect(second.answer()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        // Not "not subscribed", which callers word as "try again": another tap on this page cannot help.
        expect(second.answer()).toBe("unavailable");
        expect(sdk.Notifications.requestPermission).toHaveBeenCalledTimes(1);
      });

      it("does not wait for a tap that was given up on before its opt-in began", async () => {
        // The first tap's set-up outlasts its limit, and finishes late: its opt-in never runs, so it is not one
        // that is still out. Were it counted as one, nothing would ever end it.
        const sdk = fakeSdk();
        let finishSetUp!: () => void;
        sdk.init = vi.fn(() => new Promise<void>((resolve) => (finishSetUp = resolve)));
        const first = await tap(sdk);
        await vi.advanceTimersByTimeAsync(PUSH_SDK_START_DEADLINE_MS);
        expect(first.answer()).toBe("unavailable");
        finishSetUp();
        await Promise.all(first.running);
        expect(sdk.User.PushSubscription.optIn).not.toHaveBeenCalled();

        // The browser was asked directly meanwhile, and allows alerts. The member taps again.
        browserAllows();
        const browser = browserPush(false);
        sdk.Notifications.requestPermission = vi.fn(async () => {
          browser.getSubscription.mockResolvedValue({ endpoint: "https://push/1" });
        });
        const second = await tap(sdk);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(second.answer()).toBe("subscribed");
        expect(sdk.Notifications.requestPermission).toHaveBeenCalledTimes(1);
      });

      it("does not wait for an earlier one that broke off", async () => {
        // The first tap's registration is refused outright. It is over, whatever way it ended: the next tap
        // registers the device at once.
        browserAllows();
        const browser = browserPush(false);
        const sdk = fakeSdk();
        sdk.Notifications.requestPermission = vi
          .fn(async (): Promise<boolean | void> => {
            browser.getSubscription.mockResolvedValue({ endpoint: "https://push/1" });
          })
          .mockRejectedValueOnce(new Error("push service refused"));
        const first = await tap(sdk);
        await Promise.all(first.running);
        await vi.advanceTimersByTimeAsync(0);
        expect(first.answer()).toBe("failed");

        const second = await tap(sdk);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(second.answer()).toBe("subscribed");
        expect(sdk.Notifications.requestPermission).toHaveBeenCalledTimes(2);
      });

      /** The SDK with the browser's question up: its first opt-in waits on the member, later ones end at once. */
      function sdkWithItsQuestionUp(onAnswer: () => void = () => {}) {
        const sdk = fakeSdk();
        let answerTheQuestion = () => {};
        let asked = false;
        sdk.User.PushSubscription.optIn = vi.fn(() => {
          if (asked) return Promise.resolve();
          asked = true;
          return new Promise<void>((resolve) => {
            answerTheQuestion = () => {
              onAnswer();
              resolve();
            };
          });
        });
        return { sdk, answerTheQuestion: () => answerTheQuestion() };
      }

      it("answers at once where the browser has still to be asked: the earlier one may be waiting on the member", async () => {
        const { sdk } = sdkWithItsQuestionUp();
        const first = await tap(sdk);
        const second = await tap(sdk);
        expect(sdk.User.PushSubscription.optIn).toHaveBeenCalledTimes(2);
        await Promise.all(second.running);
        await vi.advanceTimersByTimeAsync(0);
        expect(second.answer()).toBe("not_subscribed");
        expect(first.answer()).toBeUndefined();
      });

      it("waits for every opt-in still out, not only the one before it", async () => {
        const browser = browserPush(false);
        const { sdk, answerTheQuestion } = sdkWithItsQuestionUp(() => {
          browser.getSubscription.mockResolvedValue({ endpoint: "https://push/1" });
        });
        // The first tap's question stays up. The second tap is answered at once, with the first still out.
        const first = await tap(sdk);
        const second = await tap(sdk);
        await Promise.all(second.running);
        // The member says yes, and taps a third time while the first opt-in is registering the device.
        browserAllows();
        const third = await tap(sdk);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(third.answer()).toBeUndefined();
        expect(sdk.Notifications.requestPermission).not.toHaveBeenCalled();

        answerTheQuestion();
        await Promise.all([...first.running, ...third.running]);
        await vi.advanceTimersByTimeAsync(0);
        expect(first.answer()).toBe("subscribed");
        expect(third.answer()).toBe("subscribed");
      });
    });

    it("leaves no timer behind once the opt-in has ended", async () => {
      const sdk = fakeSdk();
      const opt = await start(sdk);
      await Promise.all(opt.running);
      await vi.advanceTimersByTimeAsync(0);
      expect(opt.answer()).toBe("not_subscribed");
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("keeps the yes-or-no answer for callers that only need that", async () => {
    const sdk = fakeSdk();
    await expect(optIn(sdk, optInOneSignalPush)).resolves.toBe(false);
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      sdk.User.PushSubscription.optedIn = true;
    });
    await expect(optIn(sdk, optInOneSignalPush)).resolves.toBe(true);
    sdk.User.PushSubscription.optIn = vi.fn(async () => {
      throw new Error("broke off");
    });
    await expect(optIn(sdk, optInOneSignalPush)).resolves.toBe(false);
    document.head.querySelectorAll('script[src*="OneSignalSDK"]').forEach((el) => el.remove());
    window.__openrunOneSignalLoaded = undefined;
    await expect(optIn(null, optInOneSignalPush)).resolves.toBe(false);
  });
});

/**
 * What the Alerts tab asks before it offers "Turn on" to a member whose browser already allows alerts. A device
 * that is allowed and was never registered gets nothing, and has to be offered "Turn on" again. The browser says
 * which it is. The SDK's "opted in" does not: it reads true as soon as the choice is recorded and the browser
 * allows alerts.
 */
describe("whether this device has a push subscription", () => {
  /** Reads with the SDK loaded and set up, as it is once the root hook has run. */
  async function read<T>(call: () => Promise<T>, sdk: ReturnType<typeof fakeSdk>) {
    window.__openrunOneSignalLoaded = true;
    window.__openrunOneSignalInited = true;
    const pending = call();
    await Promise.resolve();
    await Promise.resolve();
    const queued = (window.OneSignalDeferred ?? []) as Array<(os: unknown) => unknown>;
    for (const job of queued) await job(sdk);
    window.OneSignalDeferred = undefined;
    return pending;
  }
  const optedIn = () => {
    const sdk = fakeSdk();
    sdk.User.PushSubscription.optedIn = true;
    return sdk;
  };
  const browserAllows = () => {
    (window.Notification as unknown as { permission: string }).permission = "granted";
  };

  it("is unknown until the SDK is set up, never 'not subscribed'", async () => {
    await expect(devicePushSubscriptionState()).resolves.toBe("unknown");
    await expect(isOneSignalSubscribed()).resolves.toBe(false);
  });

  it("is subscribed when the browser allows alerts and holds a push subscription", async () => {
    browserAllows();
    browserPush(true);
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("subscribed");
    await expect(read(isOneSignalSubscribed, optedIn())).resolves.toBe(true);
    // Whatever the SDK reads: an older one does not catch up with a yes that another open copy took first, and
    // would have a registered device offered "Turn on" for as long as the page stays open.
    await expect(read(devicePushSubscriptionState, fakeSdk())).resolves.toBe("subscribed");
  });

  it("is not subscribed when the browser holds none, though the SDK counts the device as opted in", async () => {
    browserAllows();
    browserPush(false);
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("not_subscribed");
    await expect(read(isOneSignalSubscribed, optedIn())).resolves.toBe(false);
    browserPush("none");
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("not_subscribed");
  });

  it("is not subscribed once the browser no longer allows alerts", async () => {
    browserPush(true);
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("not_subscribed");
  });

  it("is not subscribed while the push service has not registered what the browser holds", async () => {
    browserAllows();
    browserPush(true);
    const sdk = optedIn();
    sdk.User.PushSubscription.id = "local-6f1c0a52";
    await expect(read(devicePushSubscriptionState, sdk)).resolves.toBe("not_subscribed");
    await expect(read(isOneSignalSubscribed, sdk)).resolves.toBe(false);
    // No id says nothing either way: a newer SDK shows none until its service has given one, and any SDK shows
    // none for a moment after it starts.
    sdk.User.PushSubscription.id = undefined;
    await expect(read(devicePushSubscriptionState, sdk)).resolves.toBe("subscribed");
    sdk.User.PushSubscription.id = null;
    await expect(read(devicePushSubscriptionState, sdk)).resolves.toBe("subscribed");
  });

  it("goes by the SDK where the browser cannot say what it holds", async () => {
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("subscribed");
    await expect(read(devicePushSubscriptionState, fakeSdk())).resolves.toBe("not_subscribed");
    const unregistered = optedIn();
    unregistered.User.PushSubscription.id = "local-6f1c0a52";
    await expect(read(devicePushSubscriptionState, unregistered)).resolves.toBe("not_subscribed");
    browserPush("throws");
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("subscribed");
    browserPush(false);
    (window as { safari?: unknown }).safari = { pushNotification: {} };
    await expect(read(devicePushSubscriptionState, optedIn())).resolves.toBe("subscribed");
    await expect(read(isOneSignalSubscribed, optedIn())).resolves.toBe(true);
  });
});

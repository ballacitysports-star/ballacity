// OneSignal Web Push integration
// App ID is public; safe to inline.
import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { isManagedUser } from "@/lib/managed-children";
import { openDeepLink } from "@/lib/deep-links";

export const ONESIGNAL_APP_ID = "c6024ea7-b1a2-4f64-b43a-783971d802f9";

declare global {
  interface Window {
    OneSignal?: any;
    OneSignalDeferred?: Array<(os: any) => void>;
    __openrunOneSignalLoaded?: boolean;
    __openrunOneSignalInited?: boolean;
    /**
     * The signed-in member whose device this is (useOneSignal), until they sign out (logoutOneSignal). Never a
     * managed child: that device is the guardian's.
     */
    __openrunOneSignalMember?: string;
    /** The member the push SDK was last told about. */
    __openrunOneSignalLinked?: string;
    /** Settles once no opt-in is out any more (optInOneSignalPushOutcome): the next one waits its turn on it. */
    __openrunOneSignalOptIn?: Promise<void>;
  }
}

function loadSdk(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined") return resolve();
    if (window.__openrunOneSignalLoaded) return resolve();
    window.OneSignalDeferred = window.OneSignalDeferred || [];
    const s = document.createElement("script");
    s.src = "https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js";
    s.defer = true;
    s.onload = () => {
      window.__openrunOneSignalLoaded = true;
      resolve();
    };
    s.onerror = () => reject(new Error("Failed to load OneSignal SDK"));
    document.head.appendChild(s);
  });
}

/**
 * Routes taps on push alerts to the exact game / chat / profile they refer to.
 * When the app is already open we route client-side instead of reloading.
 */
function attachClickHandler(OneSignal: any) {
  if (typeof window === "undefined") return;
  if ((window as any).__openrunOneSignalClickBound) return;
  try {
    OneSignal.Notifications.addEventListener("click", (event: any) => {
      const url: string | undefined =
        event?.result?.url ??
        event?.notification?.launchURL ??
        event?.notification?.url ??
        event?.notification?.additionalData?.url;
      if (!url) return;
      openDeepLink(url, event?.notification?.additionalData?.type ?? null);
    });
    (window as any).__openrunOneSignalClickBound = true;
  } catch (e) {
    console.warn("[onesignal] click handler failed", e);
  }
}

async function initOneSignal(userId: string) {
  if (typeof window === "undefined") return;
  try {
    await loadSdk();
  } catch (e) {
    console.warn("[onesignal] sdk load failed", e);
    return;
  }
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  window.OneSignalDeferred.push(async (OneSignal: any) => {
    try {
      if (!window.__openrunOneSignalInited) {
        await OneSignal.init({
          appId: ONESIGNAL_APP_ID,
          allowLocalhostAsSecureOrigin: true,
          serviceWorkerPath: "/OneSignalSDKWorker.js",
          notifyButton: { enable: false },
        });
        window.__openrunOneSignalInited = true;
      }
      attachClickHandler(OneSignal);
      // Signed out, or someone else signed in, while the SDK was loading and setting up: the device is not theirs.
      if (window.__openrunOneSignalMember !== userId) return;
      // Tie the device/subscription to the Supabase user id (external_id alias)
      try {
        await OneSignal.login(userId);
        if (window.__openrunOneSignalMember === userId) window.__openrunOneSignalLinked = userId;
      } catch (e) {
        console.warn("[onesignal] login failed", e);
      }
      // No permission pop-up here. Signing in used to raise one on every page, the game page included. A member is
      // asked once, after a first success, by the Home Screen and alerts offer (install-offer.ts), and can turn
      // alerts on at any time from the Alerts tab; both go through requestPushPermission.
    } catch (e) {
      console.warn("[onesignal] init error", e);
    }
  });
}

export async function logoutOneSignal() {
  if (typeof window === "undefined") return;
  // The member is leaving, and the session takes a moment longer to end. From here on nothing on this page ties
  // this device to them: not an opt-in of theirs that is still out, nor a sign-in whose SDK is still loading.
  // The push service is told below, once the SDK has taken the logout: a moment to a few seconds later. If the
  // page is left after that, the SDK sends it when it next starts on this device. If the SDK was not loaded, or
  // was still starting up on the page (setting up, then signing the member in) when the page was left, the logout
  // is lost with the page (docs/privacy/availability-privacy-foundation.md, "Known gap").
  window.__openrunOneSignalMember = undefined;
  window.__openrunOneSignalLinked = undefined;
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  window.OneSignalDeferred.push(async (OneSignal: any) => {
    try {
      await OneSignal.logout();
    } catch {
      /* ignore */
    }
  });
}

/**
 * Ties this device to the signed-in member where signing in could not: the SDK was blocked or lost then, and was
 * never told who signed in. Without it a subscription made by a later "Turn on" would belong to nobody until
 * BallaCity is next opened, and the member's alerts would not reach it. Not waited for: it talks to the push
 * service, and whatever called for it has its answer already. It comes after the opt-in, never alongside it: the
 * SDK then moves the subscription the opt-in made over to the member.
 *
 * It cannot mend a sign-in the push service refused. The SDK keeps the member it was told about, and does nothing
 * when it is told the same one again.
 */
function linkSignedInMember(sdk: { login: (id: string) => unknown }) {
  const member = window.__openrunOneSignalMember;
  if (!member || window.__openrunOneSignalLinked === member) return;
  const failed = (e: unknown) => console.warn("[onesignal] login failed", e);
  try {
    Promise.resolve(sdk.login(member)).then(() => {
      // Still the member signed in here: a sign-out since then has told the SDK itself, after this.
      if (window.__openrunOneSignalMember === member) window.__openrunOneSignalLinked = member;
    }, failed);
  } catch (e) {
    failed(e);
  }
}

/** Whether the browser allows alerts for this site. */
function browserAllowsAlerts(): boolean {
  return "Notification" in window && window.Notification.permission === "granted";
}

/**
 * Whether the browser itself holds a push subscription for this site: what alerts arrive through while BallaCity
 * is closed. Null where that cannot be told from here: a browser without service workers or without the Push API,
 * one that would not say, and Safari on a Mac, which has an older push of its own that the SDK may be using. A
 * subscription made that way is not among the Push API's.
 */
async function browserPushSubscribed(): Promise<boolean | null> {
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
    const safari = (window as { safari?: { pushNotification?: unknown } }).safari;
    if (safari?.pushNotification != null) return null;
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const registration of registrations) {
      if (await registration.pushManager.getSubscription()) return true;
    }
    return false;
  } catch {
    return null;
  }
}

/** How the push SDK marks a subscription that its service has not registered yet. Older SDKs show such an id. */
const UNREGISTERED_ID_PREFIX = "local-";

/**
 * Whether alerts can reach this device while BallaCity is closed.
 *
 * The browser decides, where it can say: it allows alerts and holds a push subscription for this site. The SDK's
 * own "opted in" is not asked there. That value is the member's choice together with the permission as the SDK
 * last saw it, whether or not the device was ever registered: true for a device that is allowed and was never
 * registered, and false for a registered one when another open copy of BallaCity took the member's yes first (an
 * older SDK does not catch up until the page is loaded again). BallaCity never opts a device out through the SDK,
 * so the choice in it has nothing to add. It is taken only where the browser cannot say what it holds.
 *
 * What the browser cannot know is whether the push service registered the subscription. Where the SDK shows the
 * id of one that its service has not taken, the device is not subscribed. An older SDK can go on showing that id
 * for the rest of a visit in which its service did take the subscription (one saved on an earlier visit and sent
 * on this one): the device then reads as not subscribed until "Turn on" is tapped or the page is loaded again.
 */
async function deviceSubscribed(sdk: {
  User: { PushSubscription: { optedIn?: boolean; id?: string | null } };
}): Promise<boolean> {
  const held = await browserPushSubscribed();
  const { id, optedIn } = sdk.User.PushSubscription;
  if (typeof id === "string" && id.startsWith(UNREGISTERED_ID_PREFIX)) return false;
  if (held === null) return optedIn === true;
  return held && browserAllowsAlerts();
}

/**
 * How long a tap on "Turn on" waits for the push service to be ready for its opt-in: its script loaded, started and
 * set up. The script can be fetched and still never run (a later file of it blocked, or lost on a weak connection),
 * its set-up can stall, and nothing says so: without a limit the button that was tapped would stay busy for good,
 * with no question and no message.
 *
 * Under five seconds on purpose. Safari, and any browser that only asks during a tap, counts a tap for about that
 * long. Given up on inside it, the browser can still be asked directly (requestPushPermission) and will ask.
 */
export const PUSH_SDK_START_DEADLINE_MS = 4_000;

/**
 * How long the opt-in may take once the browser allows alerts: the whole of it where the browser allowed them
 * before the tap, and what is left of it after the member's yes to the browser's question. No question can be
 * waiting for the member then, so one that has not finished by now is given up on.
 */
export const PUSH_OPT_IN_DEADLINE_MS = 10_000;

/** How often an opt-in that is under way looks whether the browser has come to allow alerts. */
const PUSH_ANSWER_WATCH_MS = 500;

/**
 * How long an opt-in that is under way is waited on while the browser has still to be asked. Its question waits for
 * the member and has no limit of its own, but an opt-in can also start and never ask (a push service that takes the
 * call without being set up). After this long the tap stops waiting, so no "Turn on" stays busy for good.
 */
export const PUSH_ANSWER_DEADLINE_MS = 60_000;

/** How a call into the SDK ended. `underWay`: the call had passed its `begin()` by then. */
type SdkCall<T> =
  | { ended: "done"; value: T }
  /** The SDK could not be loaded. */
  | { ended: "no-sdk" }
  | { ended: "threw"; underWay: boolean }
  /** A limit ran out. */
  | { ended: "gave-up"; underWay: boolean };

type SdkLimits = {
  /** Given up on unless the call has passed its `begin()` by then. */
  beginWithinMs?: number;
  /** Given up on unless the call has finished by then, or `onceAllowedMs` has started to count. */
  endWithinMs?: number;
  /**
   * Given up on unless the call has finished this long after the browser came to allow alerts while the call was
   * out. The member has answered by then: what is left is the push service's own work, and it gets this long
   * however late the answer came.
   */
  onceAllowedMs?: number;
};

/**
 * What is run with the SDK. `begin` is for the one step that must not come late: the job calls it just before, and
 * stops when it answers false.
 */
type SdkJob<T> = (os: any, begin: () => boolean) => Promise<T>;

/**
 * Runs `fn` once the OneSignal SDK is loaded, and says how that ended. A call that is given up on (a limit ran
 * out) never takes the step behind its `begin()` afterwards, however late the SDK turns up.
 */
async function callOneSignal<T>(fn: SdkJob<T>, limits: SdkLimits = {}): Promise<SdkCall<T>> {
  let underWay = false;
  let givenUp = false;
  const begin = () => {
    if (givenUp) return false;
    underWay = true;
    return true;
  };
  const run = (async (): Promise<SdkCall<T>> => {
    try {
      await loadSdk();
    } catch (e) {
      console.warn("[onesignal] sdk load failed", e);
      return { ended: "no-sdk" };
    }
    return new Promise<SdkCall<T>>((resolve) => {
      window.OneSignalDeferred = window.OneSignalDeferred || [];
      window.OneSignalDeferred.push(async (OneSignal: any) => {
        // Given up on: the caller has moved on, and an opt-in now would put the browser's question up long after
        // the tap that asked for it, or a second time.
        if (givenUp) return resolve({ ended: "gave-up", underWay: false });
        try {
          resolve({ ended: "done", value: await fn(OneSignal, begin) });
        } catch (e) {
          console.warn("[onesignal] call failed", e);
          resolve({ ended: "threw", underWay });
        }
      });
    });
  })();
  const { beginWithinMs, endWithinMs, onceAllowedMs } = limits;
  if (!beginWithinMs && !endWithinMs) return run;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let watch: ReturnType<typeof setInterval> | undefined;
  const limit = new Promise<SdkCall<T>>((resolve) => {
    const giveUp = (why: string) => {
      givenUp = true;
      console.warn(`[onesignal] ${why}`);
      resolve({ ended: "gave-up", underWay });
    };
    let allowed = false;
    /** Whether the limit that counts from the browser allowing alerts is running; starts it when it is due. */
    const countingFromAllowed = () => {
      if (allowed || !onceAllowedMs || !browserAllowsAlerts()) return allowed;
      allowed = true;
      clearInterval(watch);
      timers.push(
        setTimeout(() => giveUp("call did not finish in time once allowed"), onceAllowedMs),
      );
      return true;
    };
    if (beginWithinMs) {
      timers.push(
        setTimeout(() => {
          // Under way: it may be waiting for the member's answer to the browser's question.
          if (!underWay) giveUp("sdk was not ready in time");
        }, beginWithinMs),
      );
    }
    if (endWithinMs) {
      timers.push(
        setTimeout(() => {
          // Answered just now, or a moment ago: the other limit ends the call, within its own time.
          if (!countingFromAllowed()) giveUp("call did not finish in time");
        }, endWithinMs),
      );
    }
    if (onceAllowedMs) watch = setInterval(countingFromAllowed, PUSH_ANSWER_WATCH_MS);
  });
  try {
    return await Promise.race([run, limit]);
  } finally {
    timers.forEach((timer) => clearTimeout(timer));
    clearInterval(watch);
  }
}

/** Runs `fn` once the OneSignal SDK is loaded. Null when it could not be run, or threw. */
async function withOneSignal<T>(fn: SdkJob<T>): Promise<T | null> {
  if (typeof window === "undefined") return null;
  const call = await callOneSignal(fn);
  return call.ended === "done" ? call.value : null;
}

/**
 * How an opt-in ended.
 * subscribed     — this device has a push subscription.
 * not_subscribed — the SDK ran its opt-in and the device has none. Where the browser had not been asked yet, that
 *                  opt-in put the browser's own question up, so the member has been asked.
 * failed         — the SDK's opt-in was started and broke off, or was still not over after PUSH_ANSWER_DEADLINE_MS
 *                  with the browser still to answer. Where the browser had not been asked yet, it is not known
 *                  whether its question went up.
 * unavailable    — the push service could not be used: the SDK could not be loaded or set up, or was not ready in
 *                  time (an ad blocker, a privacy setting, no network), so nothing here asked the browser; or,
 *                  with the browser allowing alerts (before the tap, or by the member's yes during it), the opt-in
 *                  was not over PUSH_OPT_IN_DEADLINE_MS later.
 */
export type PushOptIn = "subscribed" | "not_subscribed" | "failed" | "unavailable";

/**
 * Opts the current device into OneSignal web push. This is what actually
 * creates the push subscription (and, where the browser has not been asked
 * yet, triggers its native permission question) so closed-app alerts can be
 * delivered.
 *
 * It always ends. Where the browser already allows alerts, the whole of it has PUSH_OPT_IN_DEADLINE_MS. Where the
 * browser has still to be asked, the stretch before the opt-in has PUSH_SDK_START_DEADLINE_MS, and the opt-in
 * itself, which may be waiting for the member's answer, PUSH_ANSWER_DEADLINE_MS more; once the member has said yes,
 * what is left of it has PUSH_OPT_IN_DEADLINE_MS (and a moment: the answer is looked for twice a second).
 */
export async function optInOneSignalPushOutcome(): Promise<PushOptIn> {
  if (typeof window === "undefined") return "unavailable";
  const call = await callOneSignal(
    async (OneSignal: any, begin) => {
      if (!window.__openrunOneSignalInited) {
        await OneSignal.init({
          appId: ONESIGNAL_APP_ID,
          allowLocalhostAsSecureOrigin: true,
          serviceWorkerPath: "/OneSignalSDKWorker.js",
          notifyButton: { enable: false },
        });
        window.__openrunOneSignalInited = true;
      }
      attachClickHandler(OneSignal);
      // The opt-in is what can put the browser's question up. A set-up that outlasted its limit stops here: the
      // caller has moved on by now, and may be asking the browser itself. Nothing was opted in, so nothing is
      // tied to the member either.
      if (!begin()) return false;
      // Opt-ins of earlier taps can still be out: given up on, with the device's registration stalled.
      const earlier = window.__openrunOneSignalOptIn;
      let over = () => {};
      const mine = new Promise<void>((resolve) => {
        over = resolve;
      });
      window.__openrunOneSignalOptIn = Promise.all([earlier, mine]).then(() => undefined);
      try {
        // Read before the opt-in, which may be what gets alerts allowed.
        const allowedBefore = browserAllowsAlerts();
        // The SDK registers one device at a time, and answers a second call at once with nothing done: this
        // opt-in would say alerts could not be turned on while the earlier one is still at it. So it waits its
        // turn, inside its own limit, and then registers the device or finds it registered. Only where the browser
        // allows alerts. Where it has still to be asked, an earlier opt-in may be waiting on the member's answer,
        // and this tap is told at once that alerts are still off.
        if (allowedBefore) await earlier;
        await OneSignal.User.PushSubscription.optIn();
        // Where the browser has still to be asked, the SDK's opt-in asks it and registers the device on a yes.
        // Where the browser allowed alerts before (an earlier yes, or the app's own question after the SDK was out
        // of reach), that opt-in only records the choice: nothing registers the device, and alerts would read as on
        // with nowhere to arrive. This is the SDK's call that registers it. It asks nothing here: the browser has
        // answered. A newer SDK answers false when it could not register.
        if (allowedBefore && (await OneSignal.Notifications.requestPermission()) === false) {
          return false;
        }
        return await deviceSubscribed(OneSignal);
      } finally {
        over();
        linkSignedInMember(OneSignal);
      }
    },
    browserAllowsAlerts()
      ? { endWithinMs: PUSH_OPT_IN_DEADLINE_MS }
      : {
          beginWithinMs: PUSH_SDK_START_DEADLINE_MS,
          endWithinMs: PUSH_SDK_START_DEADLINE_MS + PUSH_ANSWER_DEADLINE_MS,
          onceAllowedMs: PUSH_OPT_IN_DEADLINE_MS,
        },
  );
  if (call.ended === "done") return call.value ? "subscribed" : "not_subscribed";
  if (call.ended === "no-sdk") return "unavailable";
  // The opt-in is what can put the browser's question up, so a failure before it and one inside it are told apart.
  if (call.ended === "threw") return call.underWay ? "failed" : "unavailable";
  // Out of time. With the question possibly still up, that is an opt-in that broke off. With the browser allowing
  // alerts there is nothing left to ask: it is the push service out of reach.
  return call.underWay && !browserAllowsAlerts() ? "failed" : "unavailable";
}

/** Whether this device has a push subscription after an opt-in. */
export async function optInOneSignalPush(): Promise<boolean> {
  return (await optInOneSignalPushOutcome()) === "subscribed";
}

/** True when this device currently has an active OneSignal push subscription. */
export async function isOneSignalSubscribed(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (!window.__openrunOneSignalInited) return false;
  const result = await withOneSignal(deviceSubscribed);
  return result === true;
}

/**
 * Whether this device has a push subscription: "unknown" until the SDK has initialized (the root hook does that
 * shortly after sign-in), so a caller never mistakes "not loaded yet" for "not subscribed".
 */
export async function devicePushSubscriptionState(): Promise<
  "subscribed" | "not_subscribed" | "unknown"
> {
  if (typeof window === "undefined" || !window.__openrunOneSignalInited) return "unknown";
  const result = await withOneSignal(deviceSubscribed);
  if (result === null) return "unknown";
  return result ? "subscribed" : "not_subscribed";
}

/** Mount once near the app root; initializes OneSignal for the signed-in user. */
export function useOneSignal() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const managed = isManagedUser(user);
  useEffect(() => {
    // A managed child has no device of their own: this is the guardian's
    // device, acting as the child. Leave it tied to the guardian so their own
    // alerts keep arriving and the child's subscription never claims it.
    if (!userId || managed) return;
    // Kept for a later "Turn on": if the SDK cannot be reached now, that tap ties the device to the member.
    window.__openrunOneSignalMember = userId;
    void initOneSignal(userId);
    return () => {
      window.__openrunOneSignalMember = undefined;
    };
  }, [userId, managed]);
}

/**
 * The one-line offer a member gets once, after a first success (availability posted, a spot requested, a game joined
 * or a game published): turn on game alerts, and add BallaCity to the Home Screen. It replaced a card that covered the
 * bottom third of every page four seconds after it opened, the game page's Join button included.
 *
 * One exception to "after a first success": BallaCity opened from an iPhone's or iPad's Home Screen asks about alerts
 * once without one. That copy keeps its own storage, so it cannot see a success recorded in the browser tab, and
 * opening it from the Home Screen is the moment the alerts question was waiting for (see installOfferFor).
 *
 * These are its rules, kept pure so they are tested apart from the browser: the pages it may show on, which of the two
 * things it offers, and its wording.
 */
import type { PushPermission } from "@/lib/push-prompt";

/**
 * How this browser adds a site to the Home Screen.
 * native       — Android's own install prompt was captured: one tap.
 * ios          — the Share sheet of Safari, Chrome, Edge or Firefox on an iPhone or iPad.
 * android-menu — an Android browser with no install prompt of its own (Firefox, some Samsung builds).
 * in-app       — the browser inside Instagram, Facebook, TikTok and the like, which cannot add anything.
 */
export type InstallMode = "native" | "ios" | "android-menu" | "in-app";

export type InstallDevice = {
  os: "ios" | "android" | "other";
  /** null on a computer: nothing is added to a Home Screen there. */
  mode: Exclude<InstallMode, "native"> | null;
};

const IN_APP_BROWSER =
  /FBAN|FBAV|FB_IAB|Instagram|Line\/|TikTok|musical_ly|Snapchat|Twitter|LinkedInApp|Pinterest|GSA\//i;

/** iPadOS reports itself as a Mac, so a Mac with a touch screen counts as an iPad (the rule isIosBrowserTab uses). */
export function installDevice(userAgent: string, maxTouchPoints: number): InstallDevice {
  const ios =
    /iPhone|iPad|iPod/.test(userAgent) || (userAgent.includes("Macintosh") && maxTouchPoints > 1);
  const android = /Android/i.test(userAgent);
  if (!ios && !android) return { os: "other", mode: null };
  const os = ios ? "ios" : "android";
  if (IN_APP_BROWSER.test(userAgent) || (android && /; wv\)/.test(userAgent))) {
    return { os, mode: "in-app" };
  }
  return { os, mode: ios ? "ios" : "android-menu" };
}

/**
 * The only pages the offer shows on, matched exactly: lists a member browses, whose main buttons sit in the page and
 * not in a bar pinned to the bottom. A game page, account setup, a form or a page with a button bar at the bottom is
 * never one of them, and a new page gets no offer until it is added here.
 */
const OFFER_PAGES = /^\/(feed|players|teams|trainers|availability|profile)\/*$/;

export function installOfferPage(pathname: string): boolean {
  return OFFER_PAGES.test(pathname);
}

/** "alerts": ask to turn on game alerts. "install": the Home Screen line. null: say nothing. */
export type InstallOffer = "alerts" | "install" | null;

export type InstallOfferInput = {
  device: InstallDevice;
  /** Opened from the Home Screen, not in a browser tab. */
  standalone: boolean;
  /** Drawn inside another page's frame (a preview). */
  framed: boolean;
  /** A managed child's session runs on the guardian's device. */
  managed: boolean;
  permission: PushPermission;
  /** The member dismissed the push prompt on the Alerts tab, which is for good. */
  pushDismissed: boolean;
  /** The member has posted availability, asked for a spot, joined a game or published one. */
  succeeded: boolean;
  /** The Home Screen line was closed, followed ("Show me how", Install) or made moot by an install. */
  installAnswered: boolean;
  /**
   * The alerts line was closed, or "Turn on" was tapped, whatever came of it: a yes, a no, a question closed or
   * never put up, an opt-in that failed. It does not say the browser holds an answer. The Alerts tab keeps its own
   * prompt for another go.
   */
  alertsAnswered: boolean;
};

export function installOfferFor(input: InstallOfferInput): InstallOffer {
  const { device, standalone } = input;
  // A managed child is on the guardian's device: asking here would opt that device in outside the guardian's own
  // sign-in (the rule memberPushPrompt keeps), and a child is not asked to install anything on it either.
  if (input.framed || input.managed) return null;
  // BallaCity opened from an iPhone's Home Screen keeps its own storage, so a success recorded in the browser tab is
  // not there to read. Opening it from the Home Screen is itself the moment the alerts question was waiting for.
  const iosHomeScreen = device.os === "ios" && standalone;
  if (!input.succeeded && !iosHomeScreen) return null;
  // Alerts come first wherever the browser can be asked: straight away on Android and on a computer, and on an iPhone
  // only once BallaCity runs from the Home Screen. An app's built-in browser cannot deliver them.
  const canAsk = (device.os !== "ios" || standalone) && device.mode !== "in-app";
  if (canAsk && input.permission === "default" && !input.pushDismissed && !input.alertsAnswered) {
    return "alerts";
  }
  if (!standalone && device.mode !== null && !input.installAnswered) return "install";
  return null;
}

/** Wording: one line each, no provider or technical terms. */
export const INSTALL_OFFER_COPY = {
  /** An iPhone or iPad browser tab, where alerts exist only once BallaCity is on the Home Screen. */
  iosLine: "Get game alerts: add BallaCity to your Home Screen",
  /** Android asks about alerts by itself first, so its line is only about the Home Screen. */
  androidLine: "Add BallaCity to your Home Screen",
  showHow: "Show me how",
  install: "Install",
  alertsLine: "Get game alerts on this device",
  /** The Alerts tab's own button wording (MEMBER_PUSH_COPY.enableButton). */
  turnOn: "Turn on",
  close: "Close",
  /** Names the steps "Show me how" opens, for a screen reader that lands on them. */
  stepsLabel: "How to add BallaCity to your Home Screen",
  /**
   * After "Turn on". The alerts line goes away whatever the answer and does not come back, so each of these says
   * what is true of the way back. The Inbox's Alerts tab keeps its own "Turn on", except while the push service
   * cannot be used from this device (a weak or dropped connection, an ad blocker, a privacy setting): the tab may
   * have nothing to tap then. So alertsBlocked names the likely causes and what helps first, and the tab after
   * it: opening BallaCity again may not turn alerts on by itself (that depends on a setting of the push
   * provider's dashboard, which the code cannot see).
   */
  /** A yes that made the subscription, and a no: the Alerts tab's own words for both (MEMBER_PUSH_COPY). */
  alertsOn: "Push notifications are on for this device.",
  alertsDenied:
    "Notifications are blocked. Allow them for BallaCity in your browser or phone settings.",
  alertsLater: "Game alerts are off. You can turn them on any time in Inbox, under Alerts.",
  alertsFailed:
    "Couldn't turn on game alerts on this device. You can try again in Inbox, under Alerts.",
  alertsBlocked:
    "Couldn't turn on game alerts on this device. Check your connection, close and reopen BallaCity, then try again in Inbox, under Alerts. An ad blocker or a privacy setting can also stop them.",
} as const;

/**
 * How long the alertsBlocked note stays up. It names what to do and where to try again, and the line it answers is
 * gone by then: a toast's usual four seconds are over before most people have read that far.
 */
export const ALERTS_BLOCKED_NOTE_MS = 12_000;

/** The Home Screen line for this device. */
export function installLine(device: InstallDevice): string {
  return device.os === "ios" ? INSTALL_OFFER_COPY.iosLine : INSTALL_OFFER_COPY.androidLine;
}

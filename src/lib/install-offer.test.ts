import { describe, expect, it } from "vitest";
import {
  ALERTS_BLOCKED_NOTE_MS,
  INSTALL_OFFER_COPY,
  installDevice,
  installLine,
  installOfferFor,
  installOfferPage,
  type InstallOfferInput,
} from "./install-offer";
import { MEMBER_PUSH_COPY } from "./push-prompt";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.0.0 Mobile/15E148 Safari/604.1";
const IPAD_AS_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36";
const ANDROID_FIREFOX = "Mozilla/5.0 (Android 14; Mobile; rv:124.0) Gecko/124.0 Firefox/124.0";
const INSTAGRAM =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 321.0.0.0";
const ANDROID_WEBVIEW =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/123.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";

const iphone = installDevice(IPHONE, 5);
const android = installDevice(ANDROID, 5);
const computer = installDevice(DESKTOP, 0);

/** A member in a browser tab who has just had a first success, and has answered nothing. */
function offer(over: Partial<InstallOfferInput>) {
  return installOfferFor({
    device: android,
    standalone: false,
    framed: false,
    managed: false,
    permission: "default",
    pushDismissed: false,
    succeeded: true,
    installAnswered: false,
    alertsAnswered: false,
    ...over,
  });
}

describe("installOfferPage", () => {
  it("allows only the browse pages, matched exactly", () => {
    for (const path of ["/feed", "/players", "/teams", "/trainers", "/availability", "/profile"]) {
      expect(installOfferPage(path), path).toBe(true);
      expect(installOfferPage(`${path}/`), `${path}/`).toBe(true);
    }
  });

  it("never shows on a game page, in setup, on a form, or on a page with a button bar at the bottom", () => {
    const never = [
      // A game and its payment pages (the Join bar is pinned to the bottom).
      "/games/g1",
      "/games/g1/pay",
      "/games/g1/payment-setup",
      // Sign-in, account setup and consent.
      "/auth",
      "/reset-password",
      "/onboarding/age",
      "/onboarding/account-type",
      "/onboarding/welcome",
      "/onboarding/child",
      "/parent/consent/abc",
      "/family/join/abc",
      "/players/add",
      // Forms.
      "/create",
      "/profile/edit",
      "/review/new",
      "/teams/create",
      "/teams/t1/edit",
      "/trainers/create",
      "/trainers/tr1/edit",
      "/orgs/create",
      "/account/notifications",
      "/account/privacy",
      "/account/security",
      "/payments",
      "/contact",
      // A trainer's page has a Message/Book bar; a conversation has its composer.
      "/trainers/tr1",
      "/messages",
      "/messages/c1",
      // Pages nobody listed: no offer until someone adds them on purpose.
      "/teams/t1",
      "/players/p1",
      "/parent",
      "/settings",
      "/highlights",
      "/reels",
      "/",
      "",
      "/feedback",
      "/feed/extra",
    ];
    for (const path of never) expect(installOfferPage(path), path).toBe(false);
  });
});

describe("installDevice", () => {
  it("tells an iPhone, an Android phone and a computer apart", () => {
    expect(iphone).toEqual({ os: "ios", mode: "ios" });
    // Every iPhone browser adds to the Home Screen through the same Share sheet.
    expect(installDevice(IPHONE_CHROME, 5)).toEqual({ os: "ios", mode: "ios" });
    expect(android).toEqual({ os: "android", mode: "android-menu" });
    expect(installDevice(ANDROID_FIREFOX, 5)).toEqual({ os: "android", mode: "android-menu" });
    expect(computer).toEqual({ os: "other", mode: null });
  });

  it("counts a touch-screen Mac as an iPad, and a plain Mac as a computer", () => {
    expect(installDevice(IPAD_AS_MAC, 5).os).toBe("ios");
    expect(installDevice(IPAD_AS_MAC, 0).os).toBe("other");
  });

  it("knows an app's built-in browser, which cannot add anything to the Home Screen", () => {
    expect(installDevice(INSTAGRAM, 5).mode).toBe("in-app");
    expect(installDevice(ANDROID_WEBVIEW, 5).mode).toBe("in-app");
  });
});

describe("installOfferFor", () => {
  it("says nothing before a first success", () => {
    expect(offer({ succeeded: false })).toBeNull();
    expect(offer({ succeeded: false, device: iphone, permission: "unsupported" })).toBeNull();
    expect(offer({ succeeded: false, device: computer })).toBeNull();
  });

  it("asks about alerts straight away on Android, then offers the Home Screen", () => {
    expect(offer({})).toBe("alerts");
    expect(offer({ alertsAnswered: true })).toBe("install");
    expect(offer({ alertsAnswered: true, installAnswered: true })).toBeNull();
  });

  it("offers an iPhone browser tab the Home Screen only: it cannot be asked about alerts there", () => {
    expect(offer({ device: iphone, permission: "unsupported" })).toBe("install");
    // Even if the browser claimed it could be asked.
    expect(offer({ device: iphone, permission: "default" })).toBe("install");
    expect(offer({ device: iphone, permission: "unsupported", installAnswered: true })).toBeNull();
  });

  it("asks an iPhone about alerts once BallaCity is opened from the Home Screen, with or without a recorded success", () => {
    const homeScreen = { device: iphone, standalone: true } as const;
    expect(offer({ ...homeScreen, succeeded: false })).toBe("alerts");
    expect(offer({ ...homeScreen, succeeded: true })).toBe("alerts");
    // Answered, already allowed or blocked: nothing more, and never the Home Screen line (it is already there).
    expect(offer({ ...homeScreen, alertsAnswered: true })).toBeNull();
    expect(offer({ ...homeScreen, permission: "granted" })).toBeNull();
    expect(offer({ ...homeScreen, permission: "denied" })).toBeNull();
  });

  it("asks a computer about alerts after a first success, and never offers it the Home Screen", () => {
    expect(offer({ device: computer })).toBe("alerts");
    expect(offer({ device: computer, alertsAnswered: true })).toBeNull();
    expect(offer({ device: computer, permission: "granted" })).toBeNull();
  });

  it("skips the alerts question when the browser has already been answered or cannot be asked", () => {
    for (const permission of ["granted", "denied", "unsupported"] as const) {
      expect(offer({ permission }), permission).toBe("install");
    }
  });

  it("respects a member who dismissed the prompt on the Alerts tab", () => {
    expect(offer({ pushDismissed: true })).toBe("install");
    expect(offer({ pushDismissed: true, device: computer })).toBeNull();
    expect(offer({ pushDismissed: true, device: iphone, standalone: true })).toBeNull();
  });

  it("does not offer the Home Screen to BallaCity already running from it", () => {
    expect(offer({ standalone: true })).toBe("alerts");
    expect(offer({ standalone: true, alertsAnswered: true })).toBeNull();
  });

  it("never asks an app's built-in browser about alerts; it says how to open the real browser", () => {
    const inApp = installDevice(ANDROID_WEBVIEW, 5);
    expect(offer({ device: inApp })).toBe("install");
    expect(offer({ device: installDevice(INSTAGRAM, 5), permission: "unsupported" })).toBe(
      "install",
    );
  });

  it("never asks a managed child, who is on the guardian's device, whatever else is true", () => {
    expect(offer({ managed: true })).toBeNull();
    expect(offer({ managed: true, alertsAnswered: true })).toBeNull();
    expect(offer({ managed: true, device: iphone, standalone: true })).toBeNull();
    expect(offer({ managed: true, device: computer })).toBeNull();
  });

  it("says nothing inside another page's frame", () => {
    expect(offer({ framed: true })).toBeNull();
    expect(offer({ framed: true, alertsAnswered: true })).toBeNull();
  });
});

describe("wording", () => {
  it("uses the agreed line on an iPhone and a line about the Home Screen alone on Android", () => {
    expect(installLine(iphone)).toBe("Get game alerts: add BallaCity to your Home Screen");
    expect(installLine(android)).toBe("Add BallaCity to your Home Screen");
    expect(INSTALL_OFFER_COPY.showHow).toBe("Show me how");
    // The alerts button reads as it does on the Alerts tab.
    expect(INSTALL_OFFER_COPY.turnOn).toBe(MEMBER_PUSH_COPY.enableButton);
  });

  it("says a yes and a no in the Alerts tab's own words", () => {
    // The offer keeps its own copy of the two sentences, so that it has nothing to load before saying them.
    expect(INSTALL_OFFER_COPY.alertsOn).toBe(MEMBER_PUSH_COPY.enabled);
    expect(INSTALL_OFFER_COPY.alertsDenied).toBe(MEMBER_PUSH_COPY.blockedToast);
  });

  it("keeps the note about a push service out of reach up long enough to read", () => {
    // An unhurried 200 words a minute, and a second to notice the note. The line it answers is gone by then, and a
    // toast's usual four seconds are over before the second of its three steps.
    const words = INSTALL_OFFER_COPY.alertsBlocked.split(/\s+/).length;
    expect(ALERTS_BLOCKED_NOTE_MS).toBeGreaterThanOrEqual(1000 + words * 300);
    // And not for so long that it sits over the page.
    expect(ALERTS_BLOCKED_NOTE_MS).toBeLessThanOrEqual(15_000);
  });

  it("uses no provider or technical terms", () => {
    for (const text of Object.values(INSTALL_OFFER_COPY)) {
      expect(text).not.toMatch(/onesignal|subscri|token|provider|sdk|service worker|pwa/i);
    }
  });
});

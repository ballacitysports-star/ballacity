// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const env = vi.hoisted(() => ({
  pathname: "/feed",
  user: null as null | { id: string; app_metadata?: { managed?: boolean } },
  permission: "default" as "default" | "granted" | "denied" | "unsupported",
  dismissed: false,
  canPrompt: false,
  framed: false,
  request: vi.fn(),
  take: vi.fn(),
  release: vi.fn(),
  clear: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: env.pathname } }),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@/lib/notifications", () => ({
  pushPermissionState: () => env.permission,
  isPushPromptDismissed: () => env.dismissed,
  requestPushPermission: env.request,
}));
vi.mock("@/lib/install-event", () => ({
  isFramed: () => env.framed,
  useCanPromptInstall: () => env.canPrompt,
  takeInstallPrompt: env.take,
}));
vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@/lib/support/launcher-clearance", () => ({
  clearOfHelpLauncher: (el: HTMLElement | null) => {
    if (!el) return undefined;
    env.clear(el);
    return env.release;
  },
}));

import { PwaInstallPrompt } from "./PwaInstallPrompt";
import { recordFirstSuccess } from "@/lib/install-offer-store";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";

let seq = 0;
/** A member no other test has used: the store keeps each account's answers for the life of the page. */
function member(over: { managed?: boolean } = {}) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  env.user = { id, app_metadata: over.managed ? { managed: true } : {} };
  return id;
}

function on(device: string, opts: { standalone?: boolean } = {}) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(device);
  Object.defineProperty(window.navigator, "standalone", {
    value: opts.standalone === true,
    configurable: true,
  });
}

const offer = () => document.querySelector<HTMLElement>("[data-install-offer]");
const savedFor = (id: string) =>
  JSON.parse(window.localStorage.getItem(`ballacity.install-offer.${id}`) ?? "null");

function show() {
  return render(<PwaInstallPrompt />);
}

beforeEach(() => {
  window.localStorage.clear();
  env.pathname = "/feed";
  env.user = null;
  env.permission = "default";
  env.dismissed = false;
  env.canPrompt = false;
  env.framed = false;
  env.request.mockReset();
  env.take.mockReset();
  env.release.mockReset();
  env.clear.mockReset();
  env.toast.mockReset();
  env.toast.success.mockReset();
  env.toast.error.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the Home Screen and alerts offer", () => {
  it("shows nothing until the member has had a first success", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    show();
    expect(offer()).toBeNull();

    act(() => recordFirstSuccess(id));
    expect(offer()).not.toBeNull();
  });

  it("stays off a game page, account setup and forms, and shows on the next browse page", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    env.pathname = "/games/g1";
    const view = show();
    for (const path of [
      "/games/g1",
      "/games/g1/pay",
      "/onboarding/welcome",
      "/profile/edit",
      "/create",
      "/messages",
      "/trainers/tr1",
    ]) {
      env.pathname = path;
      view.rerender(<PwaInstallPrompt />);
      expect(offer(), path).toBeNull();
    }
    env.pathname = "/feed";
    view.rerender(<PwaInstallPrompt />);
    expect(offer()).not.toBeNull();
  });

  it("is one line with Show me how and a full-size close button, and is not a dialog", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    show();
    const card = offer()!;
    expect(card.getAttribute("role")).toBe("region");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(card.textContent).toContain("Get game alerts: add BallaCity to your Home Screen");
    expect(screen.getByRole("button", { name: "Show me how" })).toBeTruthy();
    const close = screen.getByRole("button", { name: "Close" });
    // 44px each way (h-11 w-11), not the old 16px icon.
    expect(close.className).toContain("h-11");
    expect(close.className).toContain("w-11");
    // Above the bottom nav, below sheets and dialogs.
    expect(card.className).toContain("z-[45]");
    expect(card.querySelector("ol")).toBeNull();
  });

  it("shows the steps on Show me how, and does not offer the Home Screen again after that", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    const view = show();
    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    const card = offer()!;
    expect(card.querySelectorAll("ol li")).toHaveLength(3);
    expect(card.textContent).toContain("Add to Home Screen");
    expect(card.textContent).toContain("open BallaCity from your Home Screen");
    expect(screen.queryByRole("button", { name: "Show me how" })).toBeNull();
    expect(savedFor(id).installAnswered).toBe(true);

    // The steps stay while the member follows them on this page, and go when they leave it.
    view.rerender(<PwaInstallPrompt />);
    expect(offer()).not.toBeNull();
    env.pathname = "/players";
    view.rerender(<PwaInstallPrompt />);
    expect(offer()).toBeNull();
    env.pathname = "/feed";
    view.rerender(<PwaInstallPrompt />);
    expect(offer()).toBeNull();
  });

  it("moves the focus to the steps, named for a screen reader, when Show me how takes its button away", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    show();
    const button = screen.getByRole("button", { name: "Show me how" });
    button.focus();
    fireEvent.click(button);
    const steps = offer()!.querySelector("ol")!;
    // Without this the focus falls back to the page's start, and nothing says the steps opened.
    expect(document.activeElement).toBe(steps);
    expect(steps.getAttribute("tabindex")).toBe("-1");
    expect(steps.getAttribute("aria-label")).toBe("How to add BallaCity to your Home Screen");
  });

  it("takes the steps away once BallaCity is installed: there is nothing left to follow", () => {
    on(ANDROID);
    const id = member();
    env.permission = "granted";
    recordFirstSuccess(id);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    expect(offer()!.querySelectorAll("ol li")).toHaveLength(3);
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(offer()).toBeNull();
    expect(savedFor(id).installAnswered).toBe(true);
  });

  it("does not bring the steps back after Android's own prompt is used while they were open", async () => {
    on(ANDROID);
    const id = member();
    env.permission = "granted";
    recordFirstSuccess(id);
    const view = show();
    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    // Android hands its install prompt over late: the steps give way to the one-tap button.
    env.canPrompt = true;
    const prompt = vi.fn(async () => {});
    env.take.mockReturnValue({ prompt, userChoice: Promise.resolve({ outcome: "accepted" }) });
    view.rerender(<PwaInstallPrompt />);
    expect(offer()!.querySelector("ol")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    // The prompt is spent; neither the button nor the steps are left on screen.
    env.canPrompt = false;
    view.rerender(<PwaInstallPrompt />);
    expect(offer()).toBeNull();
  });

  it("keeps the two buttons together under the sentence on a narrow screen, and Close beside it with the steps open", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    show();
    const action = screen.getByRole("button", { name: "Show me how" });
    const close = screen.getByRole("button", { name: "Close" });
    // One group, so the row never breaks between them and leaves Close alone on a line of its own.
    expect(action.parentElement).toBe(close.parentElement);
    const row = action.parentElement!.parentElement!;
    expect(row.className).toContain("flex-wrap");
    const sentence = row.querySelector("p")!;
    // Its full width decides whether the buttons fit beside it; it may still shrink and wrap its own words.
    expect(sentence.className).toContain("flex-auto");
    expect(sentence.className).toContain("min-w-0");

    fireEvent.click(action);
    const openRow = screen.getByRole("button", { name: "Close" }).parentElement!.parentElement!;
    expect(openRow.className).not.toContain("flex-wrap");
  });

  it("closes for good, without asking the browser and without touching the Alerts tab's own prompt", () => {
    on(ANDROID);
    const id = member();
    recordFirstSuccess(id);
    const view = show();
    expect(offer()!.getAttribute("data-install-offer")).toBe("alerts");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(offer()).toBeNull();
    expect(savedFor(id)).toEqual({ succeeded: true, installAnswered: true, alertsAnswered: true });
    expect(env.request).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("openrun.pushPromptDismissed.v1")).toBeNull();

    // Not on the next page, and not after another success.
    env.pathname = "/players";
    view.rerender(<PwaInstallPrompt />);
    act(() => recordFirstSuccess(id));
    expect(offer()).toBeNull();
  });

  it("asks about alerts first on Android, from the member's tap, then offers the Home Screen", async () => {
    on(ANDROID);
    const id = member();
    recordFirstSuccess(id);
    env.request.mockImplementation(async () => {
      env.permission = "granted";
      return { permission: "granted", subscribed: true };
    });
    show();
    expect(offer()!.textContent).toContain("Get game alerts on this device");
    // Nothing is asked of the browser until the tap.
    expect(env.request).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()!.getAttribute("data-install-offer")).toBe("install"));
    expect(env.request).toHaveBeenCalledTimes(1);
    expect(env.toast.success).toHaveBeenCalledWith("Push notifications are on for this device.");
    expect(offer()!.textContent).toContain("Add BallaCity to your Home Screen");
    expect(offer()!.textContent).not.toContain("Get game alerts");
    expect(savedFor(id)).toEqual({ succeeded: true, installAnswered: false, alertsAnswered: true });
  });

  it("opens Android's own install prompt from the Install button, once", async () => {
    on(ANDROID);
    const id = member();
    env.permission = "granted";
    env.canPrompt = true;
    recordFirstSuccess(id);
    const prompt = vi.fn(async () => {});
    env.take.mockReturnValue({ prompt, userChoice: Promise.resolve({ outcome: "dismissed" }) });
    show();
    expect(screen.queryByRole("button", { name: "Show me how" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    // Offered once: answered whichever way Android's sheet is answered.
    expect(offer()).toBeNull();
    expect(savedFor(id).installAnswered).toBe(true);
  });

  it("gives the menu steps on an Android browser with no install prompt of its own", () => {
    on(ANDROID);
    const id = member();
    env.permission = "granted";
    recordFirstSuccess(id);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    expect(offer()!.textContent).toContain("Add to Home screen");
    expect(env.take).not.toHaveBeenCalled();
  });

  it("says so when the browser blocks alerts or the device could not be set up, and asks only once", async () => {
    on(DESKTOP);
    const id = member();
    recordFirstSuccess(id);
    env.request.mockImplementation(async () => {
      env.permission = "denied";
      return { permission: "denied", subscribed: false };
    });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    expect(env.toast).toHaveBeenCalledWith(
      "Notifications are blocked. Allow them for BallaCity in your browser or phone settings.",
    );
    expect(savedFor(id).alertsAnswered).toBe(true);
    cleanup();

    const other = member();
    env.permission = "default";
    recordFirstSuccess(other);
    env.request.mockImplementation(async () => {
      env.permission = "granted";
      return { permission: "granted", subscribed: false };
    });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    // The line is gone, so "Please try again" would point at nothing: the failure says where the way back is.
    expect(env.toast.error).toHaveBeenCalledWith(
      "Couldn't turn on game alerts on this device. You can try again in Inbox, under Alerts.",
    );
    cleanup();

    // Allowed by the browser, and the push service out of reach altogether (a dropped connection, an ad blocker, a
    // privacy setting): the Alerts tab has no "Turn on" in that state, so the member is told what ends it first.
    // The tab comes after that: the offer does not come back, and reopening alone turns nothing on.
    const blocked = member();
    env.permission = "default";
    recordFirstSuccess(blocked);
    env.request.mockImplementation(async () => {
      env.permission = "granted";
      return { permission: "granted", subscribed: false, unreachable: true };
    });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    // The line it answers is gone, and the note has three steps to read: it stays up longer than a toast's usual
    // four seconds.
    expect(env.toast.error).toHaveBeenLastCalledWith(
      "Couldn't turn on game alerts on this device. Check your connection, close and reopen BallaCity, then try again in Inbox, under Alerts. An ad blocker or a privacy setting can also stop them.",
      { duration: 12_000 },
    );
    expect(savedFor(blocked).alertsAnswered).toBe(true);
    cleanup();

    const third = member();
    env.permission = "default";
    recordFirstSuccess(third);
    env.request.mockRejectedValue(new Error("boom"));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    expect(env.toast.error).toHaveBeenCalledTimes(3);
    expect(env.toast.error).toHaveBeenLastCalledWith(
      "Couldn't turn on game alerts on this device. You can try again in Inbox, under Alerts.",
    );
    expect(savedFor(third).alertsAnswered).toBe(true);
  });

  it("says where alerts can be turned on later when the browser's question is closed without an answer", async () => {
    on(ANDROID);
    const id = member();
    recordFirstSuccess(id);
    // Swiped away: the permission is still unanswered, and the request says so.
    env.request.mockResolvedValue({ permission: "default", subscribed: false });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    // Asked once: the alerts line does not come back, and the Home Screen line takes its place on Android.
    await waitFor(() => expect(offer()!.getAttribute("data-install-offer")).toBe("install"));
    expect(env.request).toHaveBeenCalledTimes(1);
    expect(env.toast).toHaveBeenCalledWith(
      "Game alerts are off. You can turn them on any time in Inbox, under Alerts.",
    );
    expect(env.toast.error).not.toHaveBeenCalled();
    expect(env.toast.success).not.toHaveBeenCalled();
    expect(savedFor(id)).toEqual({ succeeded: true, installAnswered: false, alertsAnswered: true });
    // The Alerts tab's own prompt is untouched: it is the way back.
    expect(window.localStorage.getItem("openrun.pushPromptDismissed.v1")).toBeNull();
  });

  it("cannot be tapped twice while the browser is being asked", async () => {
    on(DESKTOP);
    const id = member();
    recordFirstSuccess(id);
    let answer: (v: unknown) => void = () => {};
    env.request.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    show();
    const button = screen.getByRole("button", { name: "Turn on" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(env.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer({ permission: "granted", subscribed: true });
    });
    await waitFor(() => expect(offer()).toBeNull());
  });

  it("asks an iPhone about alerts once BallaCity is opened from the Home Screen, and offers nothing else there", async () => {
    on(IPHONE, { standalone: true });
    member();
    env.request.mockImplementation(async () => {
      env.permission = "granted";
      return { permission: "granted", subscribed: true };
    });
    show();
    expect(offer()!.getAttribute("data-install-offer")).toBe("alerts");
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    expect(env.toast.success).toHaveBeenCalledTimes(1);
  });

  it("never shows in a managed child's session, on the guardian's device", () => {
    on(ANDROID);
    const id = member({ managed: true });
    recordFirstSuccess(id);
    show();
    expect(offer()).toBeNull();
  });

  it("shows nothing while signed out, inside a frame, or once the member dismissed push on the Alerts tab", () => {
    on(DESKTOP);
    show();
    expect(offer()).toBeNull();
    cleanup();

    const id = member();
    recordFirstSuccess(id);
    env.framed = true;
    show();
    expect(offer()).toBeNull();
    cleanup();

    env.framed = false;
    env.dismissed = true;
    show();
    expect(offer()).toBeNull();
  });

  it("drops the Home Screen line once BallaCity is installed, from any page", () => {
    on(ANDROID);
    const id = member();
    env.permission = "granted";
    recordFirstSuccess(id);
    const view = show();
    expect(offer()!.getAttribute("data-install-offer")).toBe("install");
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(offer()).toBeNull();
    expect(savedFor(id).installAnswered).toBe(true);
    cleanup();

    // Installed from the browser's own menu on a page the offer never shows on: it still has its answer.
    const other = member();
    env.pathname = "/games/g1";
    show();
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(savedFor(other).installAnswered).toBe(true);
    view.unmount();
  });

  it("lifts the Help button above it while it shows, and lets it back down after", () => {
    on(IPHONE);
    const id = member();
    env.permission = "unsupported";
    recordFirstSuccess(id);
    show();
    // The offer is the bar the Help button clears; styles.css gives the page the same room (see the wiring test).
    expect(env.clear).toHaveBeenCalledTimes(1);
    expect(env.clear).toHaveBeenCalledWith(offer());
    expect(env.release).not.toHaveBeenCalled();
    // The root layout owns the body's padding, and <html>'s is the style sheet's: the offer sets neither.
    expect(document.body.style.paddingBottom).toBe("");
    expect(document.documentElement.style.paddingBottom).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(env.release).toHaveBeenCalledTimes(1);
  });
});

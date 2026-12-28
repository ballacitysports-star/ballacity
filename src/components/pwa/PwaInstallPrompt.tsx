import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";
import { EllipsisVertical, Share, SquarePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { isFramed, takeInstallPrompt, useCanPromptInstall } from "@/lib/install-event";
import {
  ALERTS_BLOCKED_NOTE_MS,
  INSTALL_OFFER_COPY as COPY,
  installDevice,
  installLine,
  installOfferFor,
  installOfferPage,
  type InstallDevice,
  type InstallMode,
} from "@/lib/install-offer";
import { answerInstallOffer, useInstallOfferState } from "@/lib/install-offer-store";
import { isManagedUser } from "@/lib/managed-children";
import {
  isPushPromptDismissed,
  pushPermissionState,
  requestPushPermission,
} from "@/lib/notifications";
import type { PushPermission } from "@/lib/push-prompt";
import { clearOfHelpLauncher } from "@/lib/support/launcher-clearance";

/** What only the browser can say. Read after mount: the server has no browser to ask. */
type Surroundings = {
  device: InstallDevice;
  standalone: boolean;
  framed: boolean;
  permission: PushPermission;
  pushDismissed: boolean;
};

function lookAround(): Surroundings {
  return {
    device: installDevice(navigator.userAgent, navigator.maxTouchPoints ?? 0),
    standalone:
      window.matchMedia?.("(display-mode: standalone)").matches === true ||
      (navigator as { standalone?: boolean }).standalone === true ||
      document.referrer.startsWith("android-app://"),
    framed: isFramed(),
    permission: pushPermissionState(),
    pushDismissed: isPushPromptDismissed(),
  };
}

function stepsFor(mode: InstallMode, os: InstallDevice["os"]): ReactNode[] {
  // In the line of text, so a long step wraps as one sentence.
  const icon = "inline-block h-4 w-4 align-text-bottom text-primary";
  const menu = <EllipsisVertical className={icon} aria-hidden />;
  // The browser inside another app (Instagram, Facebook and the like) cannot add anything itself.
  if (mode === "in-app") {
    return [
      <>
        Tap the <b>•••</b> or {menu} menu in this app
      </>,
      <>
        Choose <b>Open in {os === "ios" ? "Safari" : "Chrome"}</b> (or "Open in browser")
      </>,
      "Then add BallaCity to your Home Screen from there",
    ];
  }
  if (os !== "ios") {
    return [
      <>
        Tap the {menu} <b>menu</b> in your browser
      </>,
      <>
        Choose <b>Install</b> or <b>Add to Home screen</b>
      </>,
      <>
        Confirm with <b>Add</b>
      </>,
    ];
  }
  return [
    <>
      Tap <Share className={icon} aria-hidden /> <b>Share</b> (in the toolbar, by the address bar,
      or under •••)
    </>,
    <>
      Choose <SquarePlus className={icon} aria-hidden /> <b>Add to Home Screen</b>
    </>,
    <>
      Tap <b>Add</b>, then open BallaCity from your Home Screen
    </>,
  ];
}

/**
 * The Home Screen and alerts offer: one line above the bottom nav, shown once after a member's first success and
 * only on the pages install-offer.ts lists. Its rules are there; this draws it and carries out the answer.
 *
 * Closing it closes the whole offer for good. It never touches the Alerts tab's own prompt, which stays the way back
 * for anyone who closed this.
 */
export function PwaInstallPrompt() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const state = useInstallOfferState(userId);
  const canPromptInstall = useCanPromptInstall();
  const [around, setAround] = useState<Surroundings | null>(null);
  // "Show me how" answers the Home Screen line; its steps stay up until the member closes them, leaves the page or
  // installs.
  const [stepsOpen, setStepsOpen] = useState(false);
  const stepsRef = useRef<HTMLOListElement>(null);
  const [busy, setBusy] = useState(false);

  // Read again on each page and after each answer: the permission and the Alerts tab's dismissal change elsewhere.
  useEffect(() => {
    setAround(lookAround());
  }, [pathname, state]);

  useEffect(() => {
    setStepsOpen(false);
  }, [pathname, userId]);

  // Installed, from the offer or from the browser's own menu, on whatever page: the Home Screen line has its answer,
  // and steps that are open have been followed.
  useEffect(() => {
    if (!userId) return;
    const installed = () => {
      setStepsOpen(false);
      answerInstallOffer(userId, "install");
    };
    window.addEventListener("appinstalled", installed);
    return () => window.removeEventListener("appinstalled", installed);
  }, [userId]);

  // "Show me how" takes its own button off the page. The steps take the focus, so a keyboard or a screen reader
  // lands on them instead of at the top of the page.
  useEffect(() => {
    if (stepsOpen) stepsRef.current?.focus();
  }, [stepsOpen]);

  if (!userId || !around || !installOfferPage(pathname)) return null;
  const { device } = around;
  const showing = stepsOpen
    ? "install"
    : installOfferFor({ ...around, managed: isManagedUser(user), ...state });
  if (!showing) return null;

  const mode: InstallMode | null =
    canPromptInstall && device.os === "android" ? "native" : device.mode;
  const steps = stepsOpen && mode && mode !== "native" ? stepsFor(mode, device.os) : null;
  const line = showing === "alerts" ? COPY.alertsLine : installLine(device);

  const turnOn = async () => {
    if (busy) return;
    setBusy(true);
    try {
      // Asked from the tap itself: nothing else is waited for first, and nothing but its answer after.
      const answer = await requestPushPermission().catch(() => null);
      if (!answer || (answer.permission === "granted" && !answer.subscribed)) {
        // Where the push service could not be used, tapping again rarely helps and the Alerts tab may have
        // nothing to tap: that note says what ends it before it names the tab, and stays up long enough to read.
        if (answer?.unreachable) {
          toast.error(COPY.alertsBlocked, { duration: ALERTS_BLOCKED_NOTE_MS });
        } else toast.error(COPY.alertsFailed);
      } else if (answer.permission === "granted") {
        toast.success(COPY.alertsOn);
      } else if (answer.permission === "denied") {
        toast(COPY.alertsDenied);
      } else if (answer.permission === "default") {
        // The browser's question was closed without an answer.
        toast(COPY.alertsLater);
      }
    } finally {
      setBusy(false);
      // Asked once, whatever the answer. The Alerts tab keeps its prompt for anyone who wants another go.
      answerInstallOffer(userId, "alerts");
    }
  };

  const install = async () => {
    const event = takeInstallPrompt();
    if (!event) return;
    // The offer was taken up: Android's own sheet takes over from here, whichever way it is answered.
    setStepsOpen(false);
    answerInstallOffer(userId, "install");
    try {
      await event.prompt();
      await event.userChoice;
    } catch {
      /* the browser would not show it: its menu still offers Install */
    }
  };

  const showHow = () => {
    setStepsOpen(true);
    answerInstallOffer(userId, "install");
  };

  const [label, act]: [string, () => void] =
    showing === "alerts"
      ? [COPY.turnOn, turnOn]
      : mode === "native"
        ? [COPY.install, install]
        : [COPY.showHow, showHow];

  return (
    <div
      // Lifts the Help button above the offer. The same measurement gives the page room to scroll clear of it
      // (the html:has([data-install-offer]) rule in styles.css).
      ref={clearOfHelpLauncher}
      role="region"
      aria-label={line}
      data-install-offer={showing}
      // Above the bottom nav (z-40), below every sheet and dialog (z-50), so it never covers their buttons.
      className="fixed inset-x-3 z-[45] mx-auto max-w-md rounded-2xl border border-border bg-card text-card-foreground shadow-2xl sm:max-w-xl"
      style={{ bottom: "calc(env(safe-area-inset-bottom) + 60px)" }}
    >
      {/* One row where the sentence and its buttons fit side by side. On a phone they do not: the sentence takes
          the full width and the two buttons, kept together, go under it. With the steps open only Close is left,
          and it stays beside the sentence. */}
      <div className={`flex items-center gap-x-2 py-1.5 pl-4 pr-1.5 ${steps ? "" : "flex-wrap"}`}>
        <p className="min-w-0 flex-auto py-1.5 text-[13px] font-semibold leading-snug">{line}</p>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!steps && (
            <Button className="h-11 rounded-full px-4" onClick={act} disabled={busy}>
              {label}
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              setStepsOpen(false);
              answerInstallOffer(userId, "both");
            }}
            aria-label={COPY.close}
            className="h-11 w-11 rounded-full p-0 text-muted-foreground"
          >
            <X className="h-5 w-5" aria-hidden />
          </Button>
        </div>
      </div>
      {steps && (
        <ol
          ref={stepsRef}
          tabIndex={-1}
          aria-label={COPY.stepsLabel}
          className="list-decimal space-y-1.5 rounded-b-2xl border-t border-border py-3 pl-9 pr-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      )}
    </div>
  );
}

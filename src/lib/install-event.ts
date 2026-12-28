/**
 * Android's own "install this app" prompt, kept for the offer's Install button (install-offer.ts).
 *
 * The browser hands it over in an event, once, soon after a page loads, and puts its own bar across the bottom of the
 * screen unless the page takes the event. This module takes it as the app's code loads, before anything is drawn. The
 * offer shows much later (after a first success, on another page), so a listener that waited for the offer could miss
 * the event, and the browser's bar would cover the same buttons the offer was moved away from.
 */
import { useSyncExternalStore } from "react";

export type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let prompt: InstallPromptEvent | null = null;
let listening = false;
const listeners = new Set<() => void>();

function keep(next: InstallPromptEvent | null) {
  prompt = next;
  for (const listener of listeners) listener();
}

/** Drawn inside another page's frame (a preview): nothing is installed from there. */
export function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/**
 * Starts listening, once. Only Android sends the event to a phone; on a computer the browser keeps its own install
 * button, and the offer has none there.
 */
export function listenForInstallPrompt(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  if (isFramed() || !/Android/i.test(navigator.userAgent)) return;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    keep(event as InstallPromptEvent);
  });
  // Installed, from the offer or from the browser's own menu: the kept prompt is spent.
  window.addEventListener("appinstalled", () => keep(null));
}

listenForInstallPrompt();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether a tap can open Android's install prompt right now. */
export function useCanPromptInstall(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => prompt !== null,
    () => false,
  );
}

/** Hands the kept prompt to the caller, which may show it once: the browser refuses a second use. */
export function takeInstallPrompt(): InstallPromptEvent | null {
  const taken = prompt;
  if (taken) keep(null);
  return taken;
}

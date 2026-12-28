// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";

/** What each loaded copy of the module listens to, so one test's listeners are gone before the next "page load". */
const attached: Array<[string, EventListenerOrEventListenerObject]> = [];

/** The module as a page loads it on this device: it starts listening when it is first imported. */
async function loadOn(userAgent: string) {
  vi.resetModules();
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
    if (listener) attached.push([type, listener]);
    add(type, listener, options);
  });
  const mod = await import("./install-event");
  spy.mockRestore();
  return mod;
}

function installEvent() {
  const prompt = vi.fn(async () => {});
  const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
    prompt,
    userChoice: Promise.resolve({ outcome: "accepted" as const }),
  });
  return { event, prompt };
}

afterEach(() => {
  for (const [type, listener] of attached.splice(0)) window.removeEventListener(type, listener);
  vi.restoreAllMocks();
});

describe("install-event", () => {
  it("takes Android's install prompt over as soon as the app's code loads, with no offer drawn", async () => {
    const mod = await loadOn(ANDROID);
    const { event, prompt } = installEvent();
    window.dispatchEvent(event);
    // The browser's own bar stays away, and the prompt is kept for the offer's Install button.
    expect(event.defaultPrevented).toBe(true);
    const taken = mod.takeInstallPrompt();
    expect(taken).toBe(event);
    expect(prompt).not.toHaveBeenCalled();
    // It can be shown once: a second taker gets nothing.
    expect(mod.takeInstallPrompt()).toBeNull();
  });

  it("leaves a computer's own install button alone", async () => {
    const mod = await loadOn(DESKTOP);
    const { event } = installEvent();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(mod.takeInstallPrompt()).toBeNull();
  });

  it("forgets the prompt once BallaCity is installed, from the offer or from the browser's own menu", async () => {
    const mod = await loadOn(ANDROID);
    window.dispatchEvent(installEvent().event);
    window.dispatchEvent(new Event("appinstalled"));
    expect(mod.takeInstallPrompt()).toBeNull();
  });

  it("listens once, however often it is asked to", async () => {
    const mod = await loadOn(ANDROID);
    const add = vi.spyOn(window, "addEventListener");
    mod.listenForInstallPrompt();
    mod.listenForInstallPrompt();
    expect(add).not.toHaveBeenCalled();
  });
});

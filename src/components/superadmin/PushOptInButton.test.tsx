// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const push = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ requestPushPermission: push.request }));
const toasts = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

import { PushOptInButton } from "./PushOptInButton";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("PushOptInButton (push delivery test)", () => {
  it("opts this device in even when the member prompt was dismissed", async () => {
    window.localStorage.setItem("openrun.pushPromptDismissed.v1", "1");
    push.request.mockResolvedValue({ permission: "granted", subscribed: true });
    const onDone = vi.fn();
    render(<PushOptInButton onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on push on this device" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    expect(push.request).toHaveBeenCalledTimes(1);
    expect(toasts.success).toHaveBeenCalledWith("Push notifications are on for this device.");
  });

  it("says it failed when the browser allows push but no subscription was made", async () => {
    push.request.mockResolvedValue({ permission: "granted", subscribed: false });
    render(<PushOptInButton />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on push on this device" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(toasts.error).toHaveBeenCalledWith(
      "Couldn't turn on push notifications on this device. Please try again.",
    );
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("names the likely causes, not 'try again', when the push service cannot be used from this device", async () => {
    // Allowed in the browser, and the push service out of reach: trying again here fails the same way each time,
    // on the page meant for finding out why push does not arrive.
    push.request.mockResolvedValue({ permission: "granted", subscribed: false, unreachable: true });
    const onDone = vi.fn();
    render(<PushOptInButton onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on push on this device" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(false));
    expect(toasts.error).toHaveBeenCalledTimes(1);
    // Three steps to read: it stays up longer than a toast's usual four seconds, as on the Alerts tab.
    expect(toasts.error).toHaveBeenCalledWith(
      "Couldn't turn on push notifications on this device. Check your connection, then close and reopen BallaCity. An ad blocker or a privacy setting can also stop them.",
      { duration: 10_000 },
    );
  });

  it("says push is still off, not that it failed, when the browser's question went unanswered", async () => {
    push.request.mockResolvedValue({ permission: "default", subscribed: false });
    const onDone = vi.fn();
    render(<PushOptInButton onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on push on this device" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(false));
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveBeenCalledWith(
      "Push notifications are still off on this device. Tap the button to try again.",
    );
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.success).not.toHaveBeenCalled();
    // The button is there to tap again.
    const button = screen.getByRole("button", { name: "Turn on push on this device" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("explains a blocked browser", async () => {
    push.request.mockResolvedValue({ permission: "denied", subscribed: false });
    render(<PushOptInButton />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on push on this device" }));
    await waitFor(() => expect(toasts.error.mock.calls[0][0]).toMatch(/blocked/));
  });
});

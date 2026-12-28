// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * "Tryouts, camps & sessions" on the profile. A failed tryout sign-ups read used to hide the section, as if the member
 * or their child were signed up for nothing. It now shows an error with Try again; the section is left out only when
 * every read answered with none. A tryout cancellation whose answer was lost never says it was not cancelled: it may
 * have been saved, so the list is read again and shows what is stored.
 */
const env = vi.hoisted(() => ({
  tryouts: vi.fn(),
  sessions: vi.fn(),
  cancel: vi.fn(),
  cancelSession: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" } }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: () => ({ select: () => ({ in: async () => ({ data: [] }) }) }) },
}));
vi.mock("@/lib/tryouts.functions", () => ({
  listMyTryoutSignups: () => env.tryouts(),
  cancelTryoutRsvp: (args: unknown) => env.cancel(args),
}));
vi.mock("@/lib/trainer-requests", () => ({
  listMyTrainerRequests: () => env.sessions(),
  cancelTrainerSessionRequest: (id: string) => env.cancelSession(id),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import { MySignups } from "./MySignups";

/** What a thrown tryout cancel call says: the cancellation may have been saved before the answer was lost. */
const CANCEL_UNCONFIRMED = "Couldn't confirm your cancellation. Please check and try again.";
/** What a definite cancel failure falls back to. */
const CANCEL_FAILED = "Couldn't cancel your signup. Please try again.";

const SIGNUP = {
  postId: "p1",
  kind: "tryout",
  title: "Fall tryout",
  eventDate: null,
  location: null,
  price: null,
  teamName: "Hawks",
  cancelCutoffMin: 0,
  attendeeId: "u1",
  attendeeName: "You",
  isChild: false,
};
const OTHER_SIGNUP = { ...SIGNUP, postId: "p2", title: "Winter camp", kind: "clinic" };

function renderSignups() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MySignups />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  env.tryouts.mockReset();
  env.sessions.mockReset();
  env.cancel.mockReset();
  env.cancelSession.mockReset();
});

/** Opens the confirm for a sign-up and says yes; returns the confirm. */
async function confirmCancel(title: string) {
  const row = (await screen.findByText(title)).closest("li") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
  const confirm = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "Yes, cancel" }));
  return confirm;
}

/**
 * A definite failure leaves the confirm open: the same dialog is still on the page with "Yes, cancel" usable again.
 * A closed dialog's node can keep its last render after it leaves the page, so the node itself is checked too.
 */
async function expectConfirmStillOpen(confirm: HTMLElement) {
  await waitFor(() =>
    expect(within(confirm).getByRole("button", { name: "Yes, cancel" })).toHaveProperty(
      "disabled",
      false,
    ),
  );
  // Give any read that was started a turn to run before the reads are counted.
  await new Promise((r) => setTimeout(r, 0));
  expect(confirm.isConnected).toBe(true);
  expect(screen.getByRole("alertdialog")).toBe(confirm);
}

describe("MySignups", () => {
  it("a failed tryout read shows an error with Try again, not an empty profile", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockRejectedValue(
      new Error("Couldn't load your tryout registrations. Please try again."),
    );
    renderSignups();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your tryout sign-ups.");

    env.tryouts.mockResolvedValue([SIGNUP]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Fall tryout")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failed read of the trainer sessions says so, beside the sign-ups that loaded", async () => {
    env.tryouts.mockResolvedValue([SIGNUP]);
    env.sessions.mockRejectedValue(new Error("timeout"));
    renderSignups();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your trainer sessions.");
    expect(await screen.findByText("Fall tryout")).toBeTruthy();

    env.sessions.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Fall tryout")).toBeTruthy();
  });

  it("says so for both without a connection, instead of leaving the section out", async () => {
    onlineManager.setOnline(false);
    env.tryouts.mockRejectedValue(new Error("offline"));
    env.sessions.mockRejectedValue(new Error("offline"));
    renderSignups();
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    env.tryouts.mockResolvedValue([SIGNUP]);
    env.sessions.mockResolvedValue([]);
    onlineManager.setOnline(true);
    expect(await screen.findByText("Fall tryout")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("is left out when every read answered with none", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockResolvedValue([]);
    const { container } = renderSignups();
    await new Promise((r) => setTimeout(r, 0));
    expect(env.tryouts).toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("a tryout cancellation whose answer was lost reads the list again, so it shows what is stored", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockResolvedValueOnce([SIGNUP, OTHER_SIGNUP]).mockResolvedValue([OTHER_SIGNUP]);
    env.cancel.mockRejectedValue(new TypeError("Failed to fetch"));
    renderSignups();
    await confirmCancel("Fall tryout");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(CANCEL_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.cancel).toHaveBeenCalledWith({ data: { postId: "p1", onBehalfOf: null } });
    await waitFor(() => expect(screen.queryByText("Fall tryout")).toBeNull());
    expect(env.tryouts).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Winter camp")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("a tryout cancellation that fails outright never shows the thrown text", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockResolvedValue([SIGNUP]);
    env.cancel.mockRejectedValue(
      new Error('duplicate key value violates unique constraint "event_registrations_pkey"'),
    );
    renderSignups();
    await confirmCancel("Fall tryout");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(toast.error).mock.calls[0][0])).not.toMatch(/duplicate|constraint/);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([
    ["Unauthorized: Invalid token", "Your session has ended. Sign in again to continue."],
    ["Forbidden", "You don't have permission to do that."],
  ])(
    "a tryout cancel auth refusal (%s) is definite: refused before anything was written",
    async (thrown, words) => {
      env.sessions.mockResolvedValue([]);
      env.tryouts.mockResolvedValue([SIGNUP]);
      env.cancel.mockRejectedValue(new Error(thrown));
      renderSignups();
      const confirm = await confirmCancel("Fall tryout");
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalledWith(CANCEL_UNCONFIRMED);
      expect(toast.success).not.toHaveBeenCalled();
      await expectConfirmStillOpen(confirm);
      // Nothing was cancelled, so the list is not read again.
      expect(env.tryouts).toHaveBeenCalledTimes(1);
    },
  );

  it("a tryout cancel auth refusal with no words of its own shows the existing fallback sentence, unchanged", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockResolvedValue([SIGNUP]);
    env.cancel.mockRejectedValue(new Error("Forbidden: x"));
    renderSignups();
    const confirm = await confirmCancel("Fall tryout");
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      "Couldn't cancel your signup. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    await expectConfirmStillOpen(confirm);
    expect(env.tryouts).toHaveBeenCalledTimes(1);
  });

  it("a tryout cancel refusal the server answered keeps its own words", async () => {
    env.sessions.mockResolvedValue([]);
    env.tryouts.mockResolvedValue([SIGNUP]);
    env.cancel.mockResolvedValue({ ok: false, error: "This event has already started." });
    renderSignups();
    const confirm = await confirmCancel("Fall tryout");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This event has already started."),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    await expectConfirmStillOpen(confirm);
    // The server answered that nothing was cancelled, so the list is not read again.
    expect(env.tryouts).toHaveBeenCalledTimes(1);
  });

  it("a trainer session that can't be cancelled keeps its own words", async () => {
    env.tryouts.mockResolvedValue([]);
    env.sessions.mockResolvedValue([
      {
        id: "s1",
        trainer_id: "tr1",
        session_type: "Shooting session",
        preferred_date: null,
        preferred_start_time: null,
        status: "pending",
      },
    ]);
    env.cancelSession.mockRejectedValue(new Error("This session can't be cancelled anymore."));
    renderSignups();
    const confirm = await confirmCancel("Shooting session");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This session can't be cancelled anymore."),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(CANCEL_UNCONFIRMED);
    expect(env.cancelSession).toHaveBeenCalledWith("s1");
    // A session cancel that threw is a definite failure: the confirm stays open and the list is not read again.
    await expectConfirmStillOpen(confirm);
    expect(env.sessions).toHaveBeenCalledTimes(1);
  });
});

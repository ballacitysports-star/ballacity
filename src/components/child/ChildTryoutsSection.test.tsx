// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";

/**
 * A guardian's list of their children's tryouts. Cancelling a child's sign-up whose answer was lost never says it
 * was not cancelled: it may have been saved, so the list is read again and shows what is stored. An auth refusal is
 * definite, a refusal the server answered keeps its own words, and the thrown text is never shown.
 */
const env = vi.hoisted(() => ({ activity: vi.fn(), cancel: vi.fn(), tryoutPage: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/tryouts.functions", () => ({
  cancelTryoutRsvp: (args: unknown) => env.cancel(args),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import type { ChildActivity } from "@/lib/guardian-activity.functions";
import { ChildTryoutsSection } from "./ChildTryoutsSection";

/** What a thrown cancel call says: the cancellation may have been saved before the answer was lost. */
const CANCEL_UNCONFIRMED = "Couldn't confirm your cancellation. Please check and try again.";
/** What a definite cancel failure falls back to. */
const CANCEL_FAILED = "Couldn't cancel this tryout signup. Please try again.";

const tryout = (postId: string, title: string) => ({
  rsvpId: `r-${postId}`,
  postId,
  teamId: "team1",
  teamName: "Hawks",
  title,
  eventDate: null,
  location: null,
  attended: null,
  score: null,
  notes: null,
  cancelCutoffMin: 0,
});

const kid = (tryouts: ReturnType<typeof tryout>[]): ChildActivity =>
  ({
    childUserId: "c1",
    name: "Sam",
    avatarUrl: null,
    teams: [],
    upcoming: [],
    recent: [],
    invites: [],
    waivers: [],
    updates: [],
    tryouts,
  }) as ChildActivity;

/** The section as the guardian page reads it: the list comes from the "guardian-activity" read. */
function Page() {
  const q = useQuery({ queryKey: ["guardian-activity"], queryFn: () => env.activity() });
  return q.data ? <ChildTryoutsSection kids={q.data} multi={false} /> : null;
}

/** A read under the shared "tryouts" key (the tryout page's own), open at the same time as the guardian page. */
function TryoutPageRead() {
  useQuery({ queryKey: ["tryouts", "one", "p1"], queryFn: () => env.tryoutPage() });
  return null;
}

function renderPage(also?: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Page />
      {also}
    </QueryClientProvider>,
  );
}

/** Opens the confirm for a sign-up and says yes; returns the confirm. */
async function confirmCancel(title: string) {
  const row = (await screen.findByText(title)).closest("div.rounded-xl") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Cancel registration" }));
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

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  env.activity.mockReset();
  env.cancel.mockReset();
  env.tryoutPage.mockReset();
});

describe("ChildTryoutsSection cancel", () => {
  it("a cancellation whose answer was lost reads the list again, so it shows what is stored", async () => {
    env.activity
      .mockResolvedValueOnce([kid([tryout("p1", "Fall tryout"), tryout("p2", "Winter camp")])])
      .mockResolvedValue([kid([tryout("p2", "Winter camp")])]);
    env.cancel.mockRejectedValue(new TypeError("Failed to fetch"));
    env.tryoutPage.mockResolvedValue({ post: null });
    renderPage(<TryoutPageRead />);
    await confirmCancel("Fall tryout");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(CANCEL_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.cancel).toHaveBeenCalledWith({ data: { postId: "p1", onBehalfOf: "c1" } });
    await waitFor(() => expect(screen.queryByText("Fall tryout")).toBeNull());
    expect(env.activity).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Winter camp")).toBeTruthy();
    // The tryout's own page and lists are read again too, so they don't keep showing the child as signed up.
    await waitFor(() => expect(env.tryoutPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("a cancellation that fails outright never shows the thrown text", async () => {
    env.activity.mockResolvedValue([kid([tryout("p1", "Fall tryout")])]);
    env.cancel.mockRejectedValue(
      new Error('duplicate key value violates unique constraint "event_registrations_pkey"'),
    );
    renderPage();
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
    "an auth refusal (%s) is definite: refused before anything was written",
    async (thrown, words) => {
      env.activity.mockResolvedValue([kid([tryout("p1", "Fall tryout")])]);
      env.cancel.mockRejectedValue(new Error(thrown));
      renderPage();
      const confirm = await confirmCancel("Fall tryout");
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalledWith(CANCEL_UNCONFIRMED);
      expect(toast.success).not.toHaveBeenCalled();
      await expectConfirmStillOpen(confirm);
      // Nothing was cancelled, so the list is not read again.
      expect(env.activity).toHaveBeenCalledTimes(1);
    },
  );

  it("an auth refusal with no words of its own shows the existing fallback sentence, unchanged", async () => {
    env.activity.mockResolvedValue([kid([tryout("p1", "Fall tryout")])]);
    env.cancel.mockRejectedValue(new Error("Forbidden: x"));
    renderPage();
    const confirm = await confirmCancel("Fall tryout");
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      "Couldn't cancel this tryout signup. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    await expectConfirmStillOpen(confirm);
    expect(env.activity).toHaveBeenCalledTimes(1);
  });

  it("a refusal the server answered keeps its own words", async () => {
    env.activity.mockResolvedValue([kid([tryout("p1", "Fall tryout")])]);
    env.cancel.mockResolvedValue({ ok: false, error: "This event has already started." });
    renderPage();
    const confirm = await confirmCancel("Fall tryout");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This event has already started."),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    await expectConfirmStillOpen(confirm);
    // The server answered that nothing was cancelled, so the list is not read again.
    expect(env.activity).toHaveBeenCalledTimes(1);
  });
});

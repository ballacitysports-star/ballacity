// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const fns = vi.hoisted(() => ({
  list: vi.fn(),
  mine: vi.fn(),
  ctx: vi.fn(),
  rsvp: vi.fn(),
  cancel: vi.fn(),
  user: null as { id: string } | null,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: fns.user }) }));
vi.mock("@/lib/tryouts.functions", () => ({
  listUpcomingTryouts: fns.list,
  getTryoutRsvpContext: fns.ctx,
  rsvpTryout: fns.rsvp,
  cancelTryoutRsvp: fns.cancel,
  listMyTryoutRegistrations: fns.mine,
  listMyManagedTeams: vi.fn(),
}));
vi.mock("@/lib/team-posts.functions", () => ({ createTeamPost: vi.fn() }));
vi.mock("@/components/DraftWithAi", () => ({ DraftWithAi: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }));

import { toast } from "sonner";
import { RsvpDialog, TryoutsSection } from "./TryoutsSection";

/** What a thrown RSVP call says: the registration may have been saved before the answer was lost. */
const RSVP_UNCONFIRMED = "Couldn't confirm your registration. Please check and try again.";
/** What a thrown cancel call says: the cancellation may have been saved before the answer was lost. */
const CANCEL_UNCONFIRMED = "Couldn't confirm your cancellation. Please check and try again.";
/** What a definite cancel failure falls back to. */
const CANCEL_FAILED = "Couldn't cancel your signup. Please try again.";

const tryout = (i: number) => ({
  id: `t${i}`,
  kind: "tryout" as const,
  title: `Tryout ${i}`,
  body: null,
  teamId: `team${i}`,
  teamName: `Team ${i}`,
  eventDate: null,
  location: null,
  venueHidden: false,
  spotsMax: null,
  spotsTaken: 0,
  price: null,
  cancelCutoffMin: 0,
  refundRule: null,
  lateRefundPct: null,
});

let qc: QueryClient;
function renderSection(compact?: boolean) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TryoutsSection compact={compact} />
    </QueryClientProvider>,
  );
}

/** Lets paused queries settle, which React Query tells the component on a later task. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  fns.list.mockReset();
  fns.mine.mockReset();
  fns.ctx.mockReset();
  fns.rsvp.mockReset();
  fns.cancel.mockReset();
  fns.user = null;
});

describe("TryoutsSection", () => {
  it("is a full section with an h2 by default, listing every event", async () => {
    fns.list.mockResolvedValue([1, 2, 3, 4].map(tryout));
    renderSection();
    expect(screen.getByRole("heading", { level: 2, name: "Open tryouts & camps" })).toBeTruthy();
    expect(await screen.findAllByRole("heading", { level: 3 })).toHaveLength(4);
  });

  it("compact: a sub-block of the landing section, one heading level down, three events", async () => {
    fns.list.mockResolvedValue([1, 2, 3, 4].map(tryout));
    const { container } = renderSection(true);
    expect(
      screen.getByRole("heading", { level: 3, name: "Upcoming tryouts & camps" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    const titles = await screen.findAllByRole("heading", { level: 4 });
    expect(titles.map((t) => t.textContent)).toEqual(["Tryout 1", "Tryout 2", "Tryout 3"]);
    // Keeps the anchor sign-in returns to ("/#tryouts").
    expect(container.querySelector("section#tryouts")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Post a tryout/ })).toBeTruthy();
  });

  it("compact: more than three events shows the count and opens the rest in place", async () => {
    fns.list.mockResolvedValue([1, 2, 3, 4, 5].map(tryout));
    renderSection(true);
    expect(await screen.findAllByRole("heading", { level: 4 })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "See all 5 tryouts & camps" }));
    expect(screen.getAllByRole("heading", { level: 4 }).map((t) => t.textContent)).toEqual([
      "Tryout 1",
      "Tryout 2",
      "Tryout 3",
      "Tryout 4",
      "Tryout 5",
    ]);
    expect(screen.queryByRole("button", { name: /See all/ })).toBeNull();
  });

  it("compact: three or fewer events, no See all", async () => {
    fns.list.mockResolvedValue([1, 2, 3].map(tryout));
    renderSection(true);
    expect(await screen.findAllByRole("heading", { level: 4 })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /See all/ })).toBeNull();
  });

  it("full section never shows See all", async () => {
    fns.list.mockResolvedValue([1, 2, 3, 4, 5].map(tryout));
    renderSection();
    expect(await screen.findAllByRole("heading", { level: 3 })).toHaveLength(5);
    expect(screen.queryByRole("button", { name: /See all/ })).toBeNull();
  });
});

/**
 * A failed read is not an answer: the list says "No upcoming tryouts yet." only from an answer, a failed
 * registrations read is flagged instead of read as "not registered", and the RSVP dialog shows its form (waiver,
 * children, Registered ✓) only from an answer. A sign-up or cancellation that fails outright says so and frees its
 * buttons. A sign-up or cancellation whose answer was lost never says it was not saved: the dialog and the card read
 * it again.
 */
describe("TryoutsSection read states", () => {
  const LIST_FAILED = new Error("Couldn't load tryouts and camps. Please try again.");

  it("a failed list read offers Try again, never 'No upcoming tryouts yet.'", async () => {
    fns.list.mockRejectedValue(LIST_FAILED);
    renderSection();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load tryouts and camps.");
    expect(screen.queryByText("No upcoming tryouts yet.")).toBeNull();

    fns.list.mockResolvedValue([1, 2].map(tryout));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByRole("heading", { level: 3 })).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("before an answer it says Loading, not 'No upcoming tryouts yet.'", async () => {
    fns.list.mockReturnValue(new Promise(() => {}));
    renderSection();
    expect(await screen.findByText("Loading events…")).toBeTruthy();
    expect(screen.queryByText("No upcoming tryouts yet.")).toBeNull();
  });

  it("while offline before the first answer it says Loading, not 'No upcoming tryouts yet.'", async () => {
    onlineManager.setOnline(false);
    fns.list.mockResolvedValue([]);
    renderSection();
    await settle();
    expect(qc.getQueryState(["tryouts", "upcoming"])?.fetchStatus).toBe("paused");
    expect(fns.list).not.toHaveBeenCalled();
    expect(screen.getByText("Loading events…")).toBeTruthy();
    expect(screen.queryByText("No upcoming tryouts yet.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an answer with none says 'No upcoming tryouts yet.'", async () => {
    fns.list.mockResolvedValue([]);
    renderSection();
    expect(await screen.findByText("No upcoming tryouts yet.")).toBeTruthy();
  });

  it("a failed registrations read is flagged, not read as 'not registered'", async () => {
    fns.user = { id: "u1" };
    fns.list.mockResolvedValue([1].map(tryout));
    fns.mine.mockRejectedValue(
      new Error("Couldn't load your tryout registrations. Please try again."),
    );
    renderSection();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your tryout registrations.");

    fns.mine.mockResolvedValue(["t1"]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Registered ✓ · Manage" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  const full = () => ({ ...tryout(1), spotsMax: 10, spotsTaken: 10 });

  it("a full event still opens the dialog while the registrations are unknown, so a member can manage theirs", async () => {
    fns.user = { id: "u1" };
    fns.list.mockResolvedValue([full()]);
    fns.mine.mockRejectedValue(
      new Error("Couldn't load your tryout registrations. Please try again."),
    );
    fns.ctx.mockResolvedValue({ waiver: null, children: [], registered: ["u1"], signed: [] });
    renderSection();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't load your tryout registrations.",
    );
    const button = screen.getByRole("button", { name: "Full" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Cancel registration" })).toBeTruthy();
  });

  it("a full event is closed once the registrations answer and the member is not registered", async () => {
    fns.user = { id: "u1" };
    fns.list.mockResolvedValue([full()]);
    fns.mine.mockResolvedValue([]);
    renderSection();
    await waitFor(() => expect(fns.mine).toHaveBeenCalled());
    await settle();
    expect(screen.getByRole("button", { name: "Full" })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a full event is closed for a visitor who is not signed in", async () => {
    fns.list.mockResolvedValue([full()]);
    renderSection();
    expect(await screen.findByRole("button", { name: "Full" })).toHaveProperty("disabled", true);
    expect(fns.mine).not.toHaveBeenCalled();
  });

  it("an RSVP whose answer was lost reads the registrations again, so the card shows what is stored", async () => {
    fns.user = { id: "u1" };
    fns.list.mockResolvedValue([tryout(1)]);
    fns.mine.mockResolvedValueOnce([]).mockResolvedValue(["t1"]);
    fns.ctx
      .mockResolvedValueOnce({ waiver: null, children: [], registered: [], signed: [] })
      .mockResolvedValue({ waiver: null, children: [], registered: ["u1"], signed: [] });
    fns.rsvp.mockRejectedValue(new TypeError("Failed to fetch"));
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: "RSVP" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(RSVP_UNCONFIRMED));
    expect(toast.success).not.toHaveBeenCalled();
    expect(await within(dialog).findByText("Registered ✓")).toBeTruthy();
    // The card behind the open dialog is hidden from the accessibility tree.
    expect(
      await screen.findByRole("button", { name: "Registered ✓ · Manage", hidden: true }),
    ).toBeTruthy();
    expect(fns.mine).toHaveBeenCalledTimes(2);
  });

  it("a cancellation whose answer was lost reads the registrations again, so the card shows what is stored", async () => {
    fns.user = { id: "u1" };
    fns.list.mockResolvedValue([tryout(1)]);
    fns.mine.mockResolvedValueOnce(["t1"]).mockResolvedValue([]);
    fns.ctx
      .mockResolvedValueOnce({ waiver: null, children: [], registered: ["u1"], signed: [] })
      .mockResolvedValue({ waiver: null, children: [], registered: [], signed: [] });
    fns.cancel.mockRejectedValue(new TypeError("Failed to fetch"));
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Registered ✓ · Manage" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Cancel registration" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, cancel" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.success).not.toHaveBeenCalled();
    expect(await within(dialog).findByRole("button", { name: "RSVP" })).toBeTruthy();
    // The card behind the open dialog is hidden from the accessibility tree.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Registered ✓ · Manage", hidden: true }),
      ).toBeNull(),
    );
    expect(fns.mine).toHaveBeenCalledTimes(2);
  });
});

describe("RsvpDialog", () => {
  const CTX = { waiver: null, children: [], registered: [] as string[], signed: [] as string[] };

  function renderDialog() {
    fns.user = { id: "u1" };
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <RsvpDialog tryout={{ ...tryout(1), body: "" } as never} onClose={() => {}} />
      </QueryClientProvider>,
    );
  }

  it("a failed read shows no form, no waiver and no 'not registered' state", async () => {
    fns.ctx.mockRejectedValue(
      new Error("Couldn't load your registration details. Please try again."),
    );
    renderDialog();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your registration details.");
    expect(screen.queryByRole("button", { name: /RSVP/ })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    fns.ctx.mockResolvedValue({ ...CTX, registered: ["u1"] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Registered ✓")).toBeTruthy();
  });

  it("while offline before the first answer it says Loading…, with no form and no 'not registered' state", async () => {
    onlineManager.setOnline(false);
    fns.ctx.mockResolvedValue(CTX);
    renderDialog();
    await settle();
    expect(qc.getQueryState(["tryouts", "ctx", "t1"])?.fetchStatus).toBe("paused");
    expect(fns.ctx).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /RSVP/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel registration" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an RSVP call that fails outright never says it was not saved, reads it again and frees the button", async () => {
    fns.ctx.mockResolvedValue(CTX);
    fns.rsvp.mockRejectedValue(new Error("boom"));
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(RSVP_UNCONFIRMED));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(fns.ctx).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "RSVP" })).toHaveProperty("disabled", false),
    );
  });

  it("an RSVP saved before its answer was lost shows as registered once read again", async () => {
    fns.ctx.mockResolvedValueOnce(CTX).mockResolvedValue({ ...CTX, registered: ["u1"] });
    fns.rsvp.mockRejectedValue(new TypeError("Failed to fetch"));
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(RSVP_UNCONFIRMED));
    expect(toast.error).not.toHaveBeenCalledWith(
      "Couldn't save your registration. Please try again.",
    );
    expect(await screen.findByText("Registered ✓")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel registration" })).toBeTruthy();
  });

  it.each([
    ["Unauthorized: Invalid token", "Your session has ended. Sign in again to continue."],
    ["Forbidden", "You don't have permission to do that."],
  ])(
    "an auth refusal (%s) is definite: refused before anything was written",
    async (thrown, words) => {
      fns.ctx.mockResolvedValue(CTX);
      fns.rsvp.mockRejectedValue(new Error(thrown));
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.success).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "RSVP" })).toHaveProperty("disabled", false),
      );
    },
  );

  it("a refusal the server answered keeps its own words", async () => {
    fns.ctx.mockResolvedValue(CTX);
    fns.rsvp.mockResolvedValue({ ok: false, error: "This tryout is full." });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This tryout is full."));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a cancellation that fails outright never says it was not cancelled, reads it again and frees the buttons", async () => {
    fns.ctx.mockResolvedValue({ ...CTX, registered: ["u1"] });
    fns.cancel.mockRejectedValue(new Error("boom"));
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel registration" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(CANCEL_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(fns.ctx).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel registration" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
    expect(screen.queryByRole("button", { name: "Yes, cancel" })).toBeNull();
  });

  it("a cancellation saved before its answer was lost shows as not registered once read again", async () => {
    fns.ctx.mockResolvedValueOnce({ ...CTX, registered: ["u1"] }).mockResolvedValue(CTX);
    fns.cancel.mockRejectedValue(new TypeError("Failed to fetch"));
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel registration" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    expect(toast.error).not.toHaveBeenCalledWith(CANCEL_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "RSVP" })).toBeTruthy();
    expect(screen.queryByText("Registered ✓")).toBeNull();
    expect(screen.queryByRole("button", { name: "Yes, cancel" })).toBeNull();
  });

  it.each([
    ["Unauthorized: Invalid token", "Your session has ended. Sign in again to continue."],
    ["Forbidden", "You don't have permission to do that."],
  ])(
    "a cancel auth refusal (%s) is definite: refused before anything was written",
    async (thrown, words) => {
      fns.ctx.mockResolvedValue({ ...CTX, registered: ["u1"] });
      fns.cancel.mockRejectedValue(new Error(thrown));
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: "Cancel registration" }));
      fireEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalledWith(CANCEL_UNCONFIRMED);
      expect(toast.success).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Cancel registration" })).toHaveProperty(
          "disabled",
          false,
        ),
      );
    },
  );

  it("a cancellation saved before its answer was lost, then a new RSVP, shows no cancel confirm", async () => {
    fns.ctx
      .mockResolvedValueOnce({ ...CTX, registered: ["u1"] })
      .mockResolvedValueOnce(CTX)
      .mockResolvedValue({ ...CTX, registered: ["u1"] });
    fns.cancel.mockRejectedValue(new TypeError("Failed to fetch"));
    fns.rsvp.mockResolvedValue({ ok: true });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel registration" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CANCEL_UNCONFIRMED));
    fireEvent.click(await screen.findByRole("button", { name: "RSVP" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("You're registered!"));
    expect(await screen.findByText("Registered ✓")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel registration" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Yes, cancel" })).toBeNull();
  });

  it("a cancel refusal the server answered keeps its own words", async () => {
    fns.ctx.mockResolvedValue({ ...CTX, registered: ["u1"] });
    fns.cancel.mockResolvedValue({ ok: false, error: "Something went wrong. Please try again." });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel registration" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Something went wrong. Please try again."),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

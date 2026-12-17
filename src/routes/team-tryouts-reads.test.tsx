// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { PRINTOUT_GUARDIANS_READ_FAILED, PRINTOUT_ROSTER_READ_FAILED } from "@/lib/roster-printout";

/**
 * The team's tryout pages when a read fails.
 *
 * /teams/:id/tryouts: the check-in rows save whole (attended, score and notes together), so rows built from a failed
 * evaluations read used to write blanks over the stored scores and notes. The rows, and every control that saves,
 * now come only from the latest answer; a failed read, or a failed refresh, shows "Couldn't load applicants." with
 * Try again. The sharing switches come only from an answer too. The schedule's own read tells a refusal from a
 * failure: "Only owners, managers and coaches…" is for a refusal only, and a failure offers Try again (also on
 * /season and /invite-parent).
 *
 * While offline before the first answer (React Query pauses the read: not loading, no data, no error), each page says
 * Loading, never an empty schedule, a refusal or editable rows.
 *
 * /teams/:id/roster: the printout email used to toast "0 sent" when the roster read failed. A failure is an error toast
 * with the server's words when it sent nothing, never raw text, never a success toast.
 */
const env = vi.hoisted(() => ({
  overview: vi.fn(),
  results: vi.fn(),
  save: vi.fn(),
  sharing: vi.fn(),
  setSharing: vi.fn(),
  board: vi.fn(),
  emailRoster: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ teamId: "team-1" }),
    useSearch: () => ({}),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/tryouts.functions", () => ({
  getTeamRosterOverview: (arg: unknown) => env.overview(arg),
  getTryoutResults: (arg: unknown) => env.results(arg),
  saveTryoutEvaluation: (arg: unknown) => env.save(arg),
  getTryoutSharing: (arg: unknown) => env.sharing(arg),
  setTryoutSharing: (arg: unknown) => env.setSharing(arg),
  getRosterBoard: (arg: unknown) => env.board(arg),
  emailRosterPrintout: (arg: unknown) => env.emailRoster(arg),
  saveRosterDetails: vi.fn(),
  inviteParentToTryout: vi.fn(),
}));
vi.mock("@/lib/team-roster", () => ({
  teamRosterErrorMessage: () => "",
  useTeamRosterActions: () => ({ invite: { mutate: vi.fn(), isPending: false } }),
}));
vi.mock("@/components/RequireAuth", () => ({ withRequireAuth: (c: unknown) => c }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const { toast } = await import("sonner");
type Page = { options: { component: () => ReactNode } };
const TryoutsPage = ((await import("@/routes/teams.$teamId.tryouts")).Route as unknown as Page)
  .options.component;
const RosterPage = ((await import("@/routes/teams.$teamId.roster")).Route as unknown as Page)
  .options.component;
const SeasonPage = ((await import("@/routes/teams.$teamId.season")).Route as unknown as Page)
  .options.component;
const InviteParentPage = (
  (await import("@/routes/teams.$teamId.invite-parent")).Route as unknown as Page
).options.component;

const POST = "55555555-5555-4555-8555-555555555555";
const SOON = new Date(Date.now() + 3 * 864e5).toISOString();
const OVERVIEW = {
  waiverVersion: null,
  members: [],
  events: [
    {
      id: POST,
      title: "Fall tryout",
      kind: "tryout",
      eventDate: SOON,
      spotsMax: null,
      spotsTaken: 0,
      applied: 1,
      attended: 1,
      turnoutPct: 100,
      rsvps: [],
      availability: [],
    },
  ],
};
const ROW = {
  rsvpId: "r1",
  userId: "u1",
  name: "Mia",
  avatar: null,
  byGuardian: true,
  isMember: false,
  appliedAt: "",
  attended: true,
  score: 8,
  notes: "Quick hands",
  birthYear: 2011,
  position: "Guard",
};

const REFUSAL = "Only owners, managers and coaches can view this.";
const REFUSAL_PAGE = "Only owners, managers and coaches can view this page.";
const RESULTS_FAILED = new Error("Couldn't load applicants. Please try again.");
const ROSTER_FAILED = new Error("Couldn't load roster details. Please try again.");

let qc: QueryClient;
function show(Component: () => ReactNode, seed?: (qc: QueryClient) => void) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(qc);
  return render(
    <QueryClientProvider client={qc}>
      <Component />
    </QueryClientProvider>,
  );
}

/** Every control on the check-in screen that saves an evaluation. */
function editableControls() {
  return [
    ...screen.queryAllByRole("checkbox", { name: /attended/ }),
    ...screen.queryAllByRole("combobox", { name: /Score for/ }),
    ...screen.queryAllByPlaceholderText("Coach notes (private to staff)"),
  ];
}

beforeEach(() => {
  env.overview.mockResolvedValue(OVERVIEW);
  env.results.mockResolvedValue([ROW]);
  env.sharing.mockResolvedValue({ shareScores: true, shareNotes: false });
  env.save.mockResolvedValue({ ok: true });
});

/** Lets paused queries settle, which React Query tells the page on a later task. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
});

describe("/teams/:id/tryouts check-in", () => {
  it("shows the stored evaluation from an answer", async () => {
    show(TryoutsPage);
    expect(await screen.findByText("Mia")).toBeTruthy();
    expect(
      (screen.getByRole("combobox", { name: "Score for Mia" }) as HTMLSelectElement).value,
    ).toBe("8");
    expect(
      (screen.getByPlaceholderText("Coach notes (private to staff)") as HTMLTextAreaElement).value,
    ).toBe("Quick hands");
  });

  it("a failed read shows Couldn't load applicants. with Try again, and nothing editable", async () => {
    env.results.mockRejectedValue(RESULTS_FAILED);
    show(TryoutsPage);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load applicants.");
    expect(alert.textContent).not.toContain("Please try again.");
    expect(editableControls()).toEqual([]);
    expect(screen.queryByText("No applicants yet.")).toBeNull();
    expect(screen.queryByText(/attended$/)).toBeNull();

    env.results.mockResolvedValue([ROW]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Mia")).toBeTruthy();
    expect(editableControls()).toHaveLength(3);
  });

  it("no rows and nothing editable before an answer", async () => {
    env.results.mockReturnValue(new Promise(() => {}));
    show(TryoutsPage);
    expect(await screen.findByText("Loading applicants…")).toBeTruthy();
    expect(editableControls()).toEqual([]);
  });

  it("while offline before the first answer: Loading applicants…, no rows and nothing editable", async () => {
    onlineManager.setOnline(false);
    // The schedule answered before the connection dropped; the applicants have not.
    show(TryoutsPage, (c) => c.setQueryData(["team-roster-overview", "team-1"], OVERVIEW));
    await settle();
    expect(qc.getQueryState(["tryout-results", POST])?.fetchStatus).toBe("paused");
    expect(env.results).not.toHaveBeenCalled();
    expect(screen.getByText("Loading applicants…")).toBeTruthy();
    expect(screen.queryByText("No applicants yet.")).toBeNull();
    expect(screen.queryByText(/attended$/)).toBeNull();
    expect(editableControls()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failed refresh takes the rows away rather than leave them to save over newer ones", async () => {
    show(TryoutsPage);
    expect(await screen.findByText("Mia")).toBeTruthy();
    env.results.mockRejectedValue(RESULTS_FAILED);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["tryout-results"] });
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load applicants.");
    expect(editableControls()).toEqual([]);
    expect(env.save).not.toHaveBeenCalled();
  });

  it("the sharing switches come only from an answer", async () => {
    env.sharing.mockRejectedValue(new Error("Couldn't load sharing settings. Please try again."));
    show(TryoutsPage);
    expect(await screen.findByText("Couldn't load sharing settings.")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();

    env.sharing.mockResolvedValue({ shareScores: true, shareNotes: true });
    fireEvent.click(
      screen
        .getAllByRole("button", { name: "Try again" })
        .find((b) => b.closest("[role=alert]")?.textContent?.includes("sharing"))!,
    );
    const notes = await screen.findByRole("switch", {
      name: "Share coach notes with players and parents",
    });
    expect(notes.getAttribute("aria-checked")).toBe("true");
  });
});

describe("the schedule's read: a refusal or a failure", () => {
  it.each([
    ["/tryouts", () => TryoutsPage, REFUSAL_PAGE],
    ["/season", () => SeasonPage, REFUSAL_PAGE],
    [
      "/invite-parent",
      () => InviteParentPage,
      "Only owners, managers and coaches can send invites.",
    ],
  ])("%s keeps its refusal text for a refusal", async (_page, page, text) => {
    env.overview.mockRejectedValue(new Error(REFUSAL));
    show(page());
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each([
    ["/tryouts", () => TryoutsPage, REFUSAL_PAGE],
    ["/season", () => SeasonPage, REFUSAL_PAGE],
    [
      "/invite-parent",
      () => InviteParentPage,
      "Only owners, managers and coaches can send invites.",
    ],
  ])("%s: a failed read is not a refusal or an empty schedule", async (_page, page, text) => {
    env.overview.mockRejectedValue(ROSTER_FAILED);
    show(page());
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't load your team's events.",
    );
    expect(screen.queryByText(text)).toBeNull();
    expect(screen.queryByText(/No (tryouts|camps|tryouts or camps) yet\./)).toBeNull();
    expect(screen.queryByText(/No upcoming tryouts or camps/)).toBeNull();

    env.overview.mockResolvedValue(OVERVIEW);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findAllByText(/Fall tryout/)).length).toBeGreaterThan(0);
  });

  it.each([
    ["/tryouts", () => TryoutsPage, REFUSAL_PAGE],
    ["/season", () => SeasonPage, REFUSAL_PAGE],
    [
      "/invite-parent",
      () => InviteParentPage,
      "Only owners, managers and coaches can send invites.",
    ],
  ])(
    "%s: while offline before the first answer it says Loading…, not an empty schedule",
    async (_page, page, text) => {
      onlineManager.setOnline(false);
      show(page());
      await settle();
      expect(qc.getQueryState(["team-roster-overview", "team-1"])?.fetchStatus).toBe("paused");
      expect(env.overview).not.toHaveBeenCalled();
      expect(screen.getByText("Loading…")).toBeTruthy();
      expect(screen.queryByText(text)).toBeNull();
      expect(screen.queryByText(/No (tryouts|camps|tryouts or camps) yet\./)).toBeNull();
      expect(screen.queryByText(/No upcoming tryouts or camps/)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});

describe("/teams/:id/roster printout email", () => {
  beforeEach(() => {
    env.board.mockResolvedValue({
      upcomingTryout: { id: POST, title: "Fall tryout" },
      members: [],
      prospects: [],
    });
  });

  async function emailRoster() {
    show(RosterPage);
    fireEvent.click(await screen.findByRole("button", { name: /Email printable roster/ }));
  }

  it("says how many were sent", async () => {
    env.emailRoster.mockResolvedValue({ sent: 2, skipped: 0, failed: 0 });
    await emailRoster();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Printable roster emailed for Fall tryout: 2 sent.",
      ),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The server's own constants (roster-printout.ts), so the page and emailRosterPrintout cannot drift apart.
  it.each([PRINTOUT_GUARDIANS_READ_FAILED, PRINTOUT_ROSTER_READ_FAILED])(
    "a failure the server stopped on says so (%s), never '0 sent'",
    async (words) => {
      env.emailRoster.mockRejectedValue(new Error(words));
      await emailRoster();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /Email printable roster/ })).toHaveProperty(
        "disabled",
        false,
      );
    },
  );

  it("any other failure keeps its own words, never raw text", async () => {
    env.emailRoster.mockRejectedValue(
      new Error("permission denied for table team_members: Key (user_id)=(secret-value)"),
    );
    await emailRoster();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't send the roster emails. Try again."),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

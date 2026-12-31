// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { endDialogExit, holdDialogExitAnimation } from "@/components/ui/hold-dialog-exit.testutil";

/**
 * The "Host a game" route (src/routes/_tabs.create.tsx) and its Publish step (WP 4.2),
 * rendered with the hosting gates passed: an adult signed in, hosting as themselves.
 * Checks the route's own wiring, which PublishStepDialog.test.tsx does not reach: an
 * invalid form never opens the step and focuses the first problem (opening More options
 * for one hidden there); the host acknowledgment is never pre-checked and is asked again
 * on every open; nothing is published without it; publishing records it per game; and at
 * the limit of upcoming games the host reads why, and no day is published twice. Nor does a second press, or another
 * try after a lost answer, publish a game twice.
 */

const nav = vi.fn();
const addHostedGame = vi.fn(async (_: unknown): Promise<Record<string, unknown>> => ({
  id: "game-1",
}));
const recordSafetyAck = vi.fn(async (_: unknown) => {});
const rpc = vi.fn(async (_fn: string, _args: unknown): Promise<unknown> => ({
  data: null,
  error: null,
}));
const saveSettings = vi.fn(async (_input: unknown, _readFrom: unknown): Promise<unknown> => ({
  kind: "written",
  row: {},
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({}) }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => nav,
  useRouter: () => ({ history: { back: () => {} } }),
  useLocation: () => ({ pathname: "/create" }),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/components/public/PreviewGate", () => ({
  PreviewGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "host-1", email: "host@example.com" }, loading: false }),
}));
vi.mock("@/lib/user-prefs-store", () => ({
  useMyProfile: () => ({
    name: "Sam Host",
    username: "sam",
    avatar: "SH",
    city: "Austin",
    stats: { sportsmanship: 5 },
  }),
}));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({
    can: () => ({ allowed: true }),
    status: { cohort: "adult" },
    isLoading: false,
  }),
}));
vi.mock("@/lib/account-profiles", () => ({ useMyProfiles: () => ({ active: null }) }));
/** What the read of the member's profile sports answers. */
let profileSports = { sports: [] as string[], loaded: true, failed: false };
vi.mock("@/lib/default-sports", () => ({ useDefaultSports: () => profileSports }));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => ({ loading: false, hasOpenAvailability: true }),
}));
vi.mock("@/components/availability/AvailabilityPromptDialog", () => ({
  AvailabilityPromptBanner: () => null,
}));
vi.mock("@/components/layout/BackButton", () => ({ BackButton: () => null }));
vi.mock("@/components/ImageUploader", () => ({ ImageUploader: () => null }));
vi.mock("@/components/LocationAutocomplete", () => ({
  LocationAutocomplete: (p: {
    inputId: string;
    ariaLabel: string;
    value: string;
    onChange: (v: string) => void;
    ariaInvalid?: boolean;
    ariaDescribedBy?: string;
  }) => (
    <input
      id={p.inputId}
      aria-label={p.ariaLabel}
      aria-invalid={p.ariaInvalid || undefined}
      aria-describedby={p.ariaDescribedBy}
      value={p.value}
      onChange={(e) => p.onChange(e.target.value)}
    />
  ),
}));
vi.mock("@/lib/teams.functions", () => ({ listMyTeams: async () => [] }));
vi.mock("@/lib/trainer-orgs.functions", () => ({
  getOrgEventContext: async () => ({ org: null, official: false }),
  listMyManagedOrgs: async () => [],
}));
vi.mock("@/lib/geocode.functions", () => ({
  geocodeAddress: async () => ({ lat: 30.27, lng: -97.74 }),
}));
vi.mock("@/lib/hosted-games-store", () => ({
  addHostedGame: (a: unknown) => addHostedGame(a),
  fetchHostedGame: async () => null,
  readHostedGame: async () => null,
}));
vi.mock("@/lib/safety-acks", () => ({ recordSafetyAck: (a: unknown) => recordSafetyAck(a) }));
vi.mock("@/lib/payments", () => ({
  saveGamePaymentSettingsIfUnchanged: (input: unknown, readFrom: unknown) =>
    saveSettings(input, readFrom),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: () => {}, trackTaskError: () => {} }));
vi.mock("@/lib/nav-analytics", () => ({ trackOpenCreate: () => {} }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: (fn: string, args: unknown) => rpc(fn, args) },
}));
vi.mock("@/lib/host-snapshot", () => ({
  resolveHostSnapshot: async () => ({ name: "Sam Host", username: "sam", avatar: "SH" }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { Route } from "@/routes/_tabs.create";
import { GameUnconfirmedError } from "@/lib/game-publish";
import { formatShortDate, toDateKey } from "@/lib/game-schedule";
import { toast } from "sonner";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

function renderCreate() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
}

const venueBox = () => screen.getByRole("textbox", { name: "Venue" });
const submit = () => fireEvent.click(screen.getByRole("button", { name: /^review and publish$/i }));
const publishStep = () => screen.queryByRole("dialog", { name: /publish this game\?/i });
const hostAckBox = () => screen.getByRole("checkbox");
const publishButton = () =>
  screen.getByRole("button", { name: /^(publish game|acknowledge to publish)$/i });

async function openPublishStep(fillInWhen?: () => void) {
  renderCreate();
  await screen.findByRole("button", { name: /^review and publish$/i });
  fireEvent.change(venueBox(), { target: { value: "Rucker Park, 155th St" } });
  fillInWhen?.();
  submit();
  await waitFor(() => expect(publishStep()).not.toBeNull());
}

type Sent = { id: string; date: string; title: string; seriesId?: string };
const sentGames = () => addHostedGame.mock.calls.map(([g]) => g as Sent);
/** The store's answer when an earlier try of the game it is sent had landed, for free. */
const landedBefore = (id: string) => async (g: unknown) => ({
  ...(g as Sent),
  id,
  price: 0,
  alreadyPublished: true,
});

/** Tick the box if it isn't, press Publish, and wait until the button can be pressed again. */
async function pressPublish() {
  if (hostAckBox().getAttribute("aria-checked") !== "true") fireEvent.click(hostAckBox());
  fireEvent.click(publishButton());
  await waitFor(() => expect((publishButton() as HTMLButtonElement).disabled).toBe(false));
}

/** "Multiple days", with the first days of next month picked. */
function pickDays(count: number) {
  fireEvent.click(screen.getByRole("button", { name: "Multiple days" }));
  fireEvent.click(screen.getByRole("button", { name: "Next month" }));
  const now = new Date();
  for (let day = 1; day <= count; day++) {
    const key = toDateKey(new Date(now.getFullYear(), now.getMonth() + 1, day));
    fireEvent.click(screen.getByRole("button", { name: formatShortDate(key) }));
  }
}

beforeEach(() => {
  profileSports = { sports: [], loaded: true, failed: false };
  saveSettings.mockReset();
  saveSettings.mockImplementation(async () => ({ kind: "written", row: {} }));
  vi.mocked(toast.error).mockClear();
  try {
    window.localStorage.clear();
  } catch {
    /* no storage */
  }
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Host a game: the form's button checks the fields first", () => {
  it("an invalid form shows its problems, never opens the Publish step, and focuses the first field", async () => {
    renderCreate();
    await screen.findByRole("button", { name: /^review and publish$/i });
    submit();
    expect(publishStep()).toBeNull();
    expect(venueBox().getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("create-venue-error")?.textContent).toMatch(/add where/i);
    // The count summary is polite: it changes as each field is fixed while typing.
    const summary = document.getElementById("create-form-error");
    expect(summary?.getAttribute("role")).toBe("status");
    await waitFor(() => expect(document.activeElement).toBe(venueBox()));
    expect(addHostedGame).not.toHaveBeenCalled();
    expect(recordSafetyAck).not.toHaveBeenCalled();
  });

  it("a problem under a closed More options opens that section and focuses the field", async () => {
    renderCreate();
    await screen.findByRole("button", { name: /^review and publish$/i });
    fireEvent.change(venueBox(), { target: { value: "Rucker Park, 155th St" } });
    const more = screen.getByRole("button", { name: /more options/i });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("switch", { name: "Paid game" }));
    fireEvent.change(screen.getByLabelText("Entry fee in dollars"), { target: { value: "0" } });
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");

    submit();
    expect(publishStep()).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const fee = screen.getByLabelText("Entry fee in dollars");
    expect(fee.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(fee));
  });
});

describe("Host a game: the sport the form starts with", () => {
  const picked = (sport: string) =>
    screen.getByRole("button", { name: sport }).getAttribute("aria-pressed") === "true";

  it.each([
    ["was read", { loaded: true, failed: false }],
    // The sports are then the last ones this device knew.
    ["could not be read", { loaded: false, failed: true }],
  ])("is the first favourite sport when the profile %s", async (_name, read) => {
    profileSports = { sports: ["Soccer", "Tennis"], ...read };
    renderCreate();
    await waitFor(() => expect(picked("Soccer")).toBe(true));
    expect(picked("Basketball")).toBe(false);
  });

  it("stays as it is while the profile is still being read", async () => {
    profileSports = { sports: ["Soccer"], loaded: false, failed: false };
    renderCreate();
    await screen.findByRole("button", { name: /^review and publish$/i });
    expect(picked("Basketball")).toBe(true);
    expect(picked("Soccer")).toBe(false);
  });
});

describe("Host a game: the Publish step", () => {
  it("opens on a valid form with the host acknowledgment unticked and Publish disabled", async () => {
    await openPublishStep();
    expect(hostAckBox().getAttribute("aria-checked")).toBe("false");
    expect((publishButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("publish-summary").textContent).toContain("Rucker Park, 155th St");
  });

  it("asks again every time: closing and reopening clears the tick", async () => {
    await openPublishStep();
    fireEvent.click(hostAckBox());
    expect(hostAckBox().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^back to edit$/i }));
    await waitFor(() => expect(publishStep()).toBeNull());

    submit();
    await waitFor(() => expect(publishStep()).not.toBeNull());
    expect(hostAckBox().getAttribute("aria-checked")).toBe("false");
    expect((publishButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the summary on screen while the step fades out after Back to edit", async () => {
    holdDialogExitAnimation();
    await openPublishStep();
    fireEvent.click(screen.getByRole("button", { name: /^back to edit$/i }));
    const closing = screen.getByRole("dialog", { hidden: true });
    expect(closing.getAttribute("data-state")).toBe("closed");
    expect(screen.getByTestId("publish-summary").textContent).toContain("Rucker Park, 155th St");
    endDialogExit();
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
  });

  it("publishes nothing without the tick", async () => {
    await openPublishStep();
    fireEvent.click(publishButton());
    await act(async () => {});
    expect(addHostedGame).not.toHaveBeenCalled();
    expect(recordSafetyAck).not.toHaveBeenCalled();
  });

  it("with the tick: publishes and records the host acknowledgment for the game", async () => {
    await openPublishStep();
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() => expect(addHostedGame).toHaveBeenCalledTimes(1));
    expect(addHostedGame.mock.calls[0][0]).toMatchObject({ location: "Rucker Park, 155th St" });
    await waitFor(() =>
      expect(recordSafetyAck).toHaveBeenCalledWith({
        gameId: "game-1",
        kind: "host_responsibility",
      }),
    );
    await waitFor(() =>
      expect(nav).toHaveBeenCalledWith(expect.objectContaining({ to: "/games/$gameId" })),
    );
  });

  it("creates the new game's settings row, never writing over one", async () => {
    await openPublishStep();
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1));
    expect(saveSettings.mock.calls[0]![0]).toMatchObject({ game_id: "game-1" });
    // null: the row is only created (an INSERT); one already there is left as it is.
    expect(saveSettings.mock.calls[0]![1]).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("says the settings weren't saved when a row was already there", async () => {
    saveSettings.mockResolvedValueOnce({ kind: "changed" });
    await openPublishStep();
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Your game was saved, but its approval and fee settings weren't. Check them on the game page.",
      ),
    );
  });
});

describe("Host a game: at the limit of upcoming games", () => {
  /** The refusal as PostgREST answers it (migration 20261227120000): its code is in HINT. */
  const LIMIT = {
    code: "22023",
    hint: "HOST_GAME_LIMIT",
    message:
      "You can have up to 50 upcoming games at a time. Cancel one, or wait until one has been played.",
  };
  const publishedDays = () => addHostedGame.mock.calls.map(([g]) => (g as { date: string }).date);

  it("part-way through several days: says how many were published and why, then sends only the other days", async () => {
    await openPublishStep(() => pickDays(4));
    expect(screen.getByTestId("publish-summary").textContent).toContain("4 days");
    addHostedGame
      .mockResolvedValueOnce({ id: "game-1" })
      .mockResolvedValueOnce({ id: "game-2" })
      .mockRejectedValueOnce(LIMIT);
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        `Only 2 of 4 games were published. ${LIMIT.message} Check your hosted games before trying again.`,
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(nav).toHaveBeenCalledWith({ to: "/games/$gameId", params: { gameId: "game-1" } });
    const [first, second, refused] = publishedDays();

    // Pressed again before the game page opens, now with room: the two published days are not sent again.
    await waitFor(() => expect((publishButton() as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId("publish-summary").textContent).toContain("2 days");
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Created 2 games"));
    const again = publishedDays().slice(3);
    expect(again).toHaveLength(2);
    expect(again[0]).toBe(refused);
    expect(again).not.toContain(first);
    expect(again).not.toContain(second);
  });

  it("the first game refused: says why, and nothing opens", async () => {
    await openPublishStep();
    addHostedGame.mockRejectedValueOnce(LIMIT);
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(`Couldn't publish your game. ${LIMIT.message}`),
    );
    expect(nav).not.toHaveBeenCalled();
    expect(recordSafetyAck).not.toHaveBeenCalled();
    expect(publishStep()).not.toBeNull();
  });

  it("published, but no room for its next dates: says why it doesn't repeat", async () => {
    await openPublishStep(() => fireEvent.click(screen.getByRole("radio", { name: "Every week" })));
    rpc.mockResolvedValueOnce({ data: null, error: LIMIT });
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        `Game published, but it couldn't be set to repeat. ${LIMIT.message}`,
      ),
    );
    expect(rpc).toHaveBeenCalledWith("game_series_start", {
      _game: "game-1",
      _freq: "weekly",
      _until: null,
    });
    expect(toast.success).toHaveBeenCalledWith("Game published");
  });
});

describe("Host a game: one game per publish", () => {
  const GAME_PAGE = expect.objectContaining({
    to: "/games/$gameId",
    params: { gameId: "game-1" },
  });

  it("two presses in one tick publish one game", async () => {
    await openPublishStep();
    fireEvent.click(hostAckBox());
    // The handler as drawn, called twice: React redraws between two real clicks, so those can't share a tick here.
    const button = publishButton() as unknown as Record<string, { onClick: () => void }>;
    const { onClick } = button[Object.keys(button).find((k) => k.startsWith("__reactProps"))!]!;
    act(() => {
      onClick();
      onClick();
    });
    await waitFor(() => expect(nav).toHaveBeenCalledWith(GAME_PAGE));
    // Time for a second publish, were there one, to send its game.
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(addHostedGame).toHaveBeenCalledTimes(1);
  });

  it("stays busy until the game page has opened; after that, a press only opens the game", async () => {
    let opened = () => {};
    nav.mockReturnValueOnce(new Promise<void>((resolve) => (opened = resolve)));
    await openPublishStep();
    fireEvent.click(hostAckBox());
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    await act(async () => {});
    const busy = screen.getByRole("button", { name: "Publishing…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);

    await act(async () => opened());
    expect((publishButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(publishButton());
    await waitFor(() => expect(nav).toHaveBeenCalledTimes(2));
    expect(nav).toHaveBeenLastCalledWith(GAME_PAGE);
    expect(addHostedGame).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("a game page that fails to open is not a failed publish", async () => {
    nav.mockRejectedValueOnce(new Error("Failed to fetch"));
    await openPublishStep();
    await pressPublish();
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("an unknown outcome: says so, stays here, and the next try sends the same id", async () => {
    addHostedGame.mockRejectedValueOnce(new GameUnconfirmedError());
    await openPublishStep();
    await pressPublish();
    expect(toast.error).toHaveBeenCalledWith(
      "We couldn't confirm that your game was published. Check your connection and try again. It won't be published twice.",
    );
    expect(nav).not.toHaveBeenCalled();

    addHostedGame.mockImplementationOnce(landedBefore("game-1"));
    await pressPublish();
    const [first, second] = sentGames();
    expect(first!.id).toMatch(/^host-/);
    expect(second!.id).toBe(first!.id);
    // Nothing was changed in between, so it reads as any other publish.
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(nav).toHaveBeenCalledWith(GAME_PAGE);
  });

  it("details changed since the first try, which had landed: says to check the game", async () => {
    addHostedGame.mockRejectedValueOnce(new GameUnconfirmedError());
    await openPublishStep();
    await pressPublish();
    fireEvent.click(screen.getByRole("button", { name: /^back to edit$/i }));
    await waitFor(() => expect(publishStep()).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /more options/i }));
    fireEvent.click(screen.getByRole("switch", { name: "Paid game" }));
    submit();
    await waitFor(() => expect(publishStep()).not.toBeNull());

    addHostedGame.mockImplementationOnce(landedBefore("game-1"));
    await pressPublish();
    const [first, second] = sentGames();
    expect(second!.id).toBe(first!.id);
    expect(toast.warning).toHaveBeenCalledWith(
      "This game was already published on an earlier try, so changes you made since may be missing. Please check its details.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    // The fee settings follow the price the game was published with.
    expect(saveSettings.mock.calls[0]![0]).toMatchObject({ game_id: "game-1", entry_fee: 0 });
  });

  it("an id that is someone else's game: an error, and a new id next time", async () => {
    addHostedGame.mockRejectedValueOnce({
      code: "23505",
      message: 'duplicate key value violates unique constraint "hosted_games_pkey"',
    });
    await openPublishStep();
    await pressPublish();
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Couldn't publish your game\./),
    );
    await pressPublish();
    const [first, second] = sentGames();
    expect(second!.id).not.toBe(first!.id);
    expect(toast.success).toHaveBeenCalledWith("Game published");
  });

  it("three days, the second unknown: the next tries send only what is missing, as one series", async () => {
    await openPublishStep(() => pickDays(3));
    addHostedGame
      .mockResolvedValueOnce({ id: "game-1" })
      .mockRejectedValueOnce(new GameUnconfirmedError());
    // The first game's settings fail too: it is published all the same.
    saveSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    await pressPublish();
    expect(toast.error).toHaveBeenLastCalledWith(
      "1 of 3 games were published, but we couldn't confirm the next one. Check your connection and try again. No game will be published twice.",
    );
    expect(nav).not.toHaveBeenCalled();

    // The second day had landed; now the third is unknown.
    addHostedGame
      .mockImplementationOnce(landedBefore("game-2"))
      .mockRejectedValueOnce(new GameUnconfirmedError());
    await pressPublish();
    // One day left.
    addHostedGame.mockResolvedValueOnce({ id: "game-3" });
    await pressPublish();

    const [day1, day2, day2Again, day3, day3Again, ...more] = sentGames();
    expect(more).toEqual([]);
    expect(new Set([day1!.date, day2!.date, day3!.date]).size).toBe(3);
    expect(day2Again).toMatchObject({ id: day2!.id, date: day2!.date });
    expect(day3Again).toMatchObject({ id: day3!.id, date: day3!.date });
    expect(day1!.seriesId).toBeTruthy();
    expect(new Set(sentGames().map((g) => g.seriesId)).size).toBe(1);
    // The series opens on its first date.
    expect(nav).toHaveBeenCalledTimes(1);
    expect(nav).toHaveBeenCalledWith(GAME_PAGE);
  });

  it("the same game on purpose, from a new form, is a second game", async () => {
    await openPublishStep();
    await pressPublish();
    cleanup();
    await openPublishStep();
    await pressPublish();
    const [first, second] = sentGames();
    expect(second).toMatchObject({ date: first!.date, title: first!.title });
    expect(second!.id).not.toBe(first!.id);
  });
});

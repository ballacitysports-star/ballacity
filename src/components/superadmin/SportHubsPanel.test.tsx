// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listSettings = vi.fn();
const setSetting = vi.fn();
const activity = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListSettings: (a: unknown) => listSettings(a),
  superadminSetSetting: (a: unknown) => setSetting(a),
  superadminSportActivity: (a: unknown) => activity(a),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SportHubsPanel } from "./SportHubsPanel";

const SETTINGS_KEY = ["superadmin-settings"];

const masked = { value: null, small: true };
const shown = (n: number) => ({ value: n, small: false });

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <SportHubsPanel />
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  // Reset, not only clear: a one-time answer a failed test left unused would otherwise reach the next test.
  listSettings.mockReset();
  setSetting.mockReset();
  activity.mockReset();
  listSettings.mockResolvedValue({
    settings: [{ key: "sport_hubs", value: { enabled: true } }],
  });
  setSetting.mockResolvedValue({});
  activity.mockResolvedValue({
    rows: [
      {
        sport: "Basketball",
        gamesCreated30d: shown(42),
        upcomingGames: shown(9),
        teams: shown(17),
      },
      { sport: "Tennis", gamesCreated30d: masked, upcomingGames: masked, teams: shown(6) },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SportHubsPanel", () => {
  it("shows exact counts at or above the threshold and a floor below it", async () => {
    renderPanel();
    expect(await screen.findByText("42")).toBeTruthy();
    expect(screen.getAllByText("<5").length).toBe(2);
    expect(screen.queryByText("0")).toBeNull();
  });

  it("saves the switch as a public setting, so anonymous visitors can read it", async () => {
    renderPanel();
    const toggle = await screen.findByRole("switch", { name: "Sport hubs" });
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    expect(setSetting.mock.calls[0][0].data).toMatchObject({
      key: "sport_hubs",
      value: { enabled: false },
      isPublic: true,
    });
  });

  it("treats a missing setting as on", async () => {
    listSettings.mockResolvedValue({ settings: [] });
    renderPanel();
    const toggle = await screen.findByRole("switch", { name: "Sport hubs" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("says so when the activity cannot load", async () => {
    activity.mockRejectedValue(new Error("nope"));
    renderPanel();
    expect(await screen.findByText("Could not load sport activity.")).toBeTruthy();
  });

  // A missing row counts as on, so with no answer the switch would show a guess.
  it("shows an error with Try again, and no switch, when the settings read fails", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the sport hubs setting.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    // The activity reads on its own and still shows.
    expect(await screen.findByText("42")).toBeTruthy();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("reads the setting again on Try again, then shows the stored switch", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer({ settings: [{ key: "sport_hubs", value: { enabled: false } }] });
    const toggle = await screen.findByRole("switch", { name: "Sport hubs" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(listSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps the switch on screen, with no alert, when a later settings refresh fails", async () => {
    listSettings
      .mockResolvedValueOnce({ settings: [{ key: "sport_hubs", value: { enabled: false } }] })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    const toggle = await screen.findByRole("switch", { name: "Sport hubs" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByRole("switch", { name: "Sport hubs" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// @vitest-environment jsdom
/**
 * Each landing-page switch saves all five flags. Built from the defaults (all shown), one click would show again every
 * section hidden on the public landing page. So the switches wait for the stored row, and a failed read shows an
 * error with "Try again" instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listSettings = vi.fn();
const setSetting = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListSettings: (a: unknown) => listSettings(a),
  superadminSetSetting: (a: unknown) => setSetting(a),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { LandingListingsPanel } from "./LandingListingsPanel";

const SETTINGS_KEY = ["superadmin-settings"];

const stored = () => ({
  settings: [
    {
      key: "landing_listings",
      value: {
        showLiveListings: true,
        showPickupGames: true,
        showTryouts: false,
        showAvailability: true,
        showTrainerSpotlight: true,
      },
    },
  ],
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <LandingListingsPanel />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  listSettings.mockReset();
  setSetting.mockReset();
  setSetting.mockResolvedValue({ ok: true });
});

describe("LandingListingsPanel", () => {
  it("shows an error with Try again when the settings read fails, and no switch", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the landing page settings.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("reads again on Try again, then shows the stored switches", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    answer(stored());
    await waitFor(() => expect(screen.getAllByRole("switch")).toHaveLength(5));
    await waitFor(() =>
      expect(screen.getAllByRole("switch")[2]!.getAttribute("aria-checked")).toBe("false"),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("saves one switch with the other stored flags kept", async () => {
    listSettings.mockResolvedValue(stored());
    renderPanel();
    await waitFor(() =>
      expect(screen.getAllByRole("switch")[2]!.getAttribute("aria-checked")).toBe("false"),
    );
    // Pickup games off; tryouts stays hidden.
    fireEvent.click(screen.getAllByRole("switch")[1]!);
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    expect(setSetting.mock.calls[0][0].data).toMatchObject({
      key: "landing_listings",
      value: {
        showLiveListings: true,
        showPickupGames: false,
        showTryouts: false,
        showAvailability: true,
        showTrainerSpotlight: true,
      },
    });
  });

  it("keeps the switches on screen, with no alert, when a later refresh fails", async () => {
    listSettings.mockResolvedValueOnce(stored()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    await waitFor(() =>
      expect(screen.getAllByRole("switch")[2]!.getAttribute("aria-checked")).toBe("false"),
    );
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getAllByRole("switch")).toHaveLength(5);
    expect(screen.getAllByRole("switch")[2]!.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

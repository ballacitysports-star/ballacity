// @vitest-environment jsdom
/**
 * A missing row reads as on, so before the read answers the switch would show a guess. The switch waits for the read,
 * and a failed read shows an error with "Try again".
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

import { HomeAvailabilityPanel } from "./HomeAvailabilityPanel";

const SETTINGS_KEY = ["superadmin-settings"];

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <HomeAvailabilityPanel />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  listSettings.mockReset();
  setSetting.mockReset();
});

describe("HomeAvailabilityPanel", () => {
  it("shows an error with Try again when the settings read fails, and no switch", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load this setting.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("reads again on Try again, then shows the stored switch", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    answer({ settings: [{ key: "home_availability_first", value: { enabled: false } }] });
    const toggle = await screen.findByRole("switch", { name: "Availability-first Home" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("treats a missing row as on once the read answers", async () => {
    listSettings.mockResolvedValue({ settings: [] });
    renderPanel();
    await waitFor(() =>
      expect(
        (screen.getByRole("switch", { name: "Availability-first Home" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(
      screen.getByRole("switch", { name: "Availability-first Home" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("keeps the switch on screen, with no alert, when a later refresh fails", async () => {
    listSettings
      .mockResolvedValueOnce({
        settings: [{ key: "home_availability_first", value: { enabled: false } }],
      })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    const toggle = await screen.findByRole("switch", { name: "Availability-first Home" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(
      screen.getByRole("switch", { name: "Availability-first Home" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

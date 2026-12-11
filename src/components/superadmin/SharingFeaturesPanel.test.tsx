// @vitest-environment jsdom
/**
 * A missing sharing setting counts as off, so with no answer every master switch would read "Off" whatever is
 * stored. The switches wait for the read, and a failed read shows an error with "Try again".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const listSettings = vi.fn();
const setSetting = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListSettings: (a: unknown) => listSettings(a),
  superadminSetSetting: (a: unknown) => setSetting(a),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SharingFeaturesPanel } from "./SharingFeaturesPanel";

const SETTINGS_KEY = ["superadmin-settings"];

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <SharingFeaturesPanel />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  listSettings.mockReset();
  setSetting.mockReset();
});

describe("SharingFeaturesPanel", () => {
  it("shows an error with Try again when the settings read fails, and no switch or state", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the sharing switches.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText("Off")).toBeNull();
    expect(screen.queryByText("On")).toBeNull();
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
    expect(screen.queryByRole("alert")).toBeNull();
    answer({ settings: [{ key: "family_posts", value: { enabled: true } }] });
    const familyPosts = await screen.findByRole("switch", { name: "Family posts" });
    expect(familyPosts.getAttribute("aria-checked")).toBe("true");
    expect(screen.getAllByText("On")).toHaveLength(1);
    // A setting missing from an answered read counts as off.
    expect(screen.getAllByText("Off")).toHaveLength(3);
  });

  it("shows Loading, and no switch or state, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderPanel();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the panel must not take that for
    // an answer.
    expect(qc.getQueryState(SETTINGS_KEY)?.fetchStatus).toBe("paused");
    expect(listSettings).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText("Off")).toBeNull();
    expect(screen.queryByText("On")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the switches on screen, with no alert, when a later refresh fails", async () => {
    listSettings
      .mockResolvedValueOnce({ settings: [{ key: "family_posts", value: { enabled: true } }] })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    const familyPosts = await screen.findByRole("switch", { name: "Family posts" });
    expect(familyPosts.getAttribute("aria-checked")).toBe("true");
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByRole("switch", { name: "Family posts" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getAllByRole("switch")).toHaveLength(4);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

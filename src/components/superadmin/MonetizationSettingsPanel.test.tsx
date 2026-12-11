// @vitest-environment jsdom
/**
 * Every monetization control saves the override blob merged into the stored row. With no stored row, one change would
 * replace the whole blob (prices, trials, fees, feature access, Free Mode), and the status would show the built-in
 * defaults as live. So the panel renders nothing that saves, and no status, until the read answers; a failed read
 * shows an error with "Try again".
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

import { MonetizationSettingsPanel } from "./MonetizationSettingsPanel";

const SETTINGS_KEY = ["superadmin-settings"];

const stored = () => ({
  settings: [
    {
      key: "monetization",
      value: {
        access: { platformFreeMode: false, merchShopEnabled: false },
        prices: { team_plan_monthly: 4900 },
      },
    },
  ],
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MonetizationSettingsPanel />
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

describe("MonetizationSettingsPanel", () => {
  it("shows an error with Try again when the settings read fails, and no status or control", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the monetization settings.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText("FREE")).toBeNull();
    expect(screen.queryByText("MONETIZING")).toBeNull();
    expect(screen.queryByRole("button", { name: /Reset all to built-in defaults/ })).toBeNull();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("shows Loading, and no control, while the read is pending", () => {
    listSettings.mockReturnValue(new Promise(() => {}));
    renderPanel();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText("FREE")).toBeNull();
  });

  it("reads again on Try again, then shows the stored status", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(stored());
    expect(await screen.findByText("MONETIZING")).toBeTruthy();
    expect(screen.queryByText("FREE")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Platform Free Mode" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("saves one switch merged into the stored row, keeping Free Mode off and the prices", async () => {
    listSettings.mockResolvedValue(stored());
    renderPanel();
    const merch = await screen.findByRole("switch", { name: "Merch shop" });
    await waitFor(() => expect(screen.getByText("MONETIZING")).toBeTruthy());
    fireEvent.click(merch);
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    const { data } = setSetting.mock.calls[0][0] as {
      data: {
        key: string;
        value: { access: Record<string, unknown>; prices: Record<string, number> };
      };
    };
    expect(data.key).toBe("monetization");
    expect(data.value.access).toMatchObject({ platformFreeMode: false, merchShopEnabled: true });
    expect(data.value.prices).toEqual({ team_plan_monthly: 4900 });
  });

  it("keeps the status and controls on screen, with no alert, when a later refresh fails", async () => {
    listSettings.mockResolvedValueOnce(stored()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("MONETIZING")).toBeTruthy();
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByText("MONETIZING")).toBeTruthy();
    expect(
      screen.getByRole("switch", { name: "Platform Free Mode" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(screen.getByRole("switch", { name: "Merch shop" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

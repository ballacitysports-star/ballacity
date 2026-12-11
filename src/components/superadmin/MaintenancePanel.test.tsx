// @vitest-environment jsdom
/**
 * The maintenance card saves the whole row from either control. Built from the default it would write enabled false,
 * switching maintenance off and opening the app to members. So the controls wait for the stored row: a read that has
 * not answered shows Loading, and a failed read shows an error with "Try again", never a control that saves.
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

import { MaintenancePanel } from "./MaintenancePanel";

const SETTINGS_KEY = ["superadmin-settings"];
const stored = () => ({
  settings: [{ key: "maintenance", value: { enabled: true, message: "Back by 9pm" } }],
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MaintenancePanel />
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

describe("MaintenancePanel", () => {
  it("shows an error with Try again when the settings read fails, and no control that saves", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the maintenance setting.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save message" })).toBeNull();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("shows Loading, and no control that saves, while the read is pending", () => {
    listSettings.mockReturnValue(new Promise(() => {}));
    renderPanel();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save message" })).toBeNull();
  });

  it("reads again on Try again, then shows the stored row", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(stored());
    const toggle = await screen.findByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Back by 9pm");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listSettings).toHaveBeenCalledTimes(2);
  });

  it("saves the message with the stored switch, once the row has loaded", async () => {
    listSettings.mockResolvedValue(stored());
    renderPanel();
    const box = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("Back by 9pm"));
    fireEvent.change(box, { target: { value: "Back by 10pm" } });
    fireEvent.click(screen.getByRole("button", { name: "Save message" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    expect(setSetting.mock.calls[0][0].data).toMatchObject({
      key: "maintenance",
      value: { enabled: true, message: "Back by 10pm" },
    });
  });

  it("keeps the controls on screen, with no alert, when a later refresh fails", async () => {
    listSettings.mockResolvedValueOnce(stored()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByRole("switch")).toBeTruthy();
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "Save message" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

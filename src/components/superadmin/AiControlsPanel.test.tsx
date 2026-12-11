// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const setSetting = vi.fn(async (_: unknown) => ({ ok: true }));
const listSettings = vi.fn();
let settings: { key: string; value: unknown }[] = [];

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListSettings: (a: unknown) => listSettings(a),
  superadminSetSetting: (arg: unknown) => setSetting(arg),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import type { AiLimitsConfig } from "@/lib/ai/config";
import { AiControlsPanel } from "./AiControlsPanel";

const SETTINGS_KEY = ["superadmin-settings"];

beforeEach(() => {
  listSettings.mockReset();
  listSettings.mockImplementation(async () => ({ settings }));
});
afterEach(() => {
  cleanup();
  setSetting.mockClear();
  settings = [];
  onlineManager.setOnline(true);
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AiControlsPanel />
    </QueryClientProvider>,
  );
  return qc;
}

type Written = {
  data: { key: string; value: { killSwitch: boolean; features: Record<string, unknown> } };
};

describe("AiControlsPanel", () => {
  it("shows moderation as always on, with no switch to turn it off", async () => {
    renderPanel();
    expect(await screen.findByText("AI running")).toBeTruthy();
    expect(screen.getAllByText("Always on")).toHaveLength(2);
    expect(screen.queryByRole("switch", { name: "Text moderation" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Highlight reels" })).toBeTruthy();
  });

  it("saves a feature toggle as the full ai_features row", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("switch", { name: "Reel Coach" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    const { data } = setSetting.mock.calls[0][0] as Written;
    expect(data.key).toBe("ai_features");
    expect(data.value.killSwitch).toBe(false);
    expect(data.value.features.reel_coach).toMatchObject({ enabled: false });
    expect(data.value.features.reel_pipeline).toMatchObject({ enabled: true });
  });

  it("loads the recommended preset into the draft and saves it as ai_limits", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: /Load recommended preset/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save all tiers" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    const { data } = setSetting.mock.calls[0][0] as {
      data: { key: string; value: AiLimitsConfig };
    };
    expect(data.key).toBe("ai_limits");
    expect(data.value.free.perFeature.reel_pipeline).toEqual({ daily: 3, monthly: 3 });
    expect(data.value.gym.perFeature.reel_pipeline).toEqual({ daily: 60, monthly: 400 });
    expect(data.value.free.maxConcurrentJobs).toBe(1);
  });

  it("reflects a halted kill switch from the database", async () => {
    settings = [{ key: "ai_features", value: { killSwitch: true } }];
    renderPanel();
    expect(await screen.findByText("All AI halted")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume AI" })).toBeTruthy();
  });
});

/**
 * Every card here saves a whole settings row. With no answer from the settings read, a card seeded from the built-in
 * defaults would overwrite the real AI configuration and could switch a halted AI back on. So a failed read shows an
 * error with "Try again" and no card at all, the kill switch included.
 */
describe("AiControlsPanel when the settings read fails", () => {
  it("shows an error with Try again, and no control that saves", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the AI settings.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    // ErrorState's full-page padding gives way to the compact one, so the alert sits in the tab like a card.
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    // No kill-switch state is guessed, and nothing on screen can write.
    expect(screen.queryByText("AI running")).toBeNull();
    expect(screen.queryByText("All AI halted")).toBeNull();
    expect(screen.queryByText(/on and unmetered/)).toBeNull();
    for (const name of [
      "Halt all AI",
      "Resume AI",
      "Save models",
      "Save all tiers",
      /Load recommended preset/,
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.queryAllByRole("spinbutton")).toHaveLength(0);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("shows Loading, and no controls, while offline before the first answer", async () => {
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
    expect(screen.queryByText("AI running")).toBeNull();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Halt all AI" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the stored kill switch", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    answer({ settings: [{ key: "ai_features", value: { killSwitch: true } }] });
    expect(await screen.findByText("All AI halted")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume AI" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(listSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps the controls on screen, with no alert, when a later refresh fails", async () => {
    listSettings.mockResolvedValueOnce({ settings: [] }).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("AI running")).toBeTruthy();
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByText("AI running")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Reel Coach" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("keeps a halt on screen, and in the next save, when the read after it fails", async () => {
    listSettings
      .mockResolvedValueOnce({ settings: [{ key: "ai_features", value: { killSwitch: false } }] })
      .mockRejectedValue(new Error("boom"));
    const qc = renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Halt all AI" }));
    const dialog = await screen.findByRole("dialog");
    const [reason, word] = within(dialog).getAllByRole("textbox");
    fireEvent.change(reason!, { target: { value: "provider incident" } });
    fireEvent.change(word!, { target: { value: "HALT" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    expect((setSetting.mock.calls[0][0] as Written).data.value.killSwitch).toBe(true);

    // The save asks for a fresh copy of the settings, and that read fails.
    await waitFor(() => expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(screen.getByText("All AI halted")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume AI" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // The next switch flipped saves the row as halted, so it does not quietly resume AI.
    fireEvent.click(screen.getByRole("switch", { name: "Reel Coach" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(2));
    const { data } = setSetting.mock.calls[1][0] as Written;
    expect(data.key).toBe("ai_features");
    expect(data.value.killSwitch).toBe(true);
    expect(data.value.features.reel_coach).toMatchObject({ enabled: false });
  });

  it("puts the saved row in the cached list as it was stored: the new value, not public", async () => {
    listSettings
      .mockResolvedValueOnce({
        settings: [
          {
            key: "ai_features",
            value: { killSwitch: false },
            description: "AI switches",
            is_public: true,
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
      })
      // The fresh read after the save never answers, so the cache holds what the save put there.
      .mockReturnValue(new Promise(() => {}));
    const qc = renderPanel();
    fireEvent.click(await screen.findByRole("switch", { name: "Reel Coach" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    const sent = (setSetting.mock.calls[0][0] as { data: { value: unknown; isPublic: boolean } })
      .data;
    expect(sent.isPublic).toBe(false);
    await waitFor(() => {
      const cached = qc.getQueryData<{ settings: Record<string, unknown>[] }>(SETTINGS_KEY);
      expect(cached?.settings.find((r) => r.key === "ai_features")).toMatchObject({
        value: sent.value,
        is_public: false,
        description: "AI switches",
      });
    });
  });
});

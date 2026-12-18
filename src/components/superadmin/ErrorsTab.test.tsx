// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const list = vi.fn();
const toastError = vi.fn();
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/error-report-admin.functions", () => ({
  superadminListErrors: (a: unknown) => list(a),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: (m: string) => toastError(m) } }));

import { ErrorsTab } from "./ErrorsTab";

const KEY = ["superadmin-errors", 168, false];
const empty = { total: 0, shown: 0, capped: false, groups: [] };
const grouped = () => ({
  total: 3,
  shown: 3,
  capped: false,
  groups: [
    {
      fingerprint: "a1",
      message: "TypeError: Cannot read properties of undefined",
      route: "/_serverFn/doThing",
      count: 3,
      signedInCount: 1,
      sources: ["server"],
      kinds: ["server_fn"],
      lastAt: "2026-11-11T11:30:00Z",
      firstAt: "2026-11-11T11:00:00Z",
    },
  ],
});
const renderTab = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ErrorsTab />
    </QueryClientProvider>,
  );
  return qc;
};
const pressed = (name: string) =>
  screen.getByRole("button", { name }).getAttribute("aria-pressed") === "true";
const lastCall = () => list.mock.calls.at(-1)?.[0];

beforeEach(() => {
  list.mockReset();
  list.mockResolvedValue(empty);
  toastError.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("ErrorsTab views (P0-8)", () => {
  it("opens on the last 7 days of every source", async () => {
    renderTab();
    await waitFor(() => expect(lastCall()).toEqual({ data: { hours: 168, serverOnly: false } }));
    expect(pressed("Last 7 days")).toBe(true);
    expect(pressed("Server only")).toBe(false);
    expect(await screen.findByText("No errors reported in this period.")).toBeTruthy();
  });

  it("Last hour with Server only reads the first hour of server failures", async () => {
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Last hour" }));
    await waitFor(() => expect(lastCall()).toEqual({ data: { hours: 1, serverOnly: false } }));
    fireEvent.click(screen.getByRole("button", { name: "Server only" }));
    await waitFor(() => expect(lastCall()).toEqual({ data: { hours: 1, serverOnly: true } }));
    expect(pressed("Last hour")).toBe(true);
    expect(pressed("Server only")).toBe(true);
    expect(screen.getByText(/pages that failed to render \(ssr\)/)).toBeTruthy();
    expect(
      screen.getByText(/scheduled workers that failed \(ssr, the message starts with the job\)/),
    ).toBeTruthy();
    expect(await screen.findByText("No server errors reported in this period.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Server only" }));
    await waitFor(() => expect(lastCall()).toEqual({ data: { hours: 1, serverOnly: false } }));
  });

  it("keeps the day, 7-day and 30-day views", async () => {
    renderTab();
    for (const [name, hours] of [
      ["Last day", 24],
      ["Last 30 days", 720],
      ["Last 7 days", 168],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(lastCall()).toEqual({ data: { hours, serverOnly: false } }));
      expect(pressed(name)).toBe(true);
    }
  });

  it("lists the grouped errors it gets back", async () => {
    list.mockResolvedValue(grouped());
    renderTab();
    expect(await screen.findByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    expect(screen.getByText("3×")).toBeTruthy();
    expect(
      screen.getByText(/\/_serverFn\/doThing · server · server_fn · 1 signed in/),
    ).toBeTruthy();
  });

  const summary = async () =>
    (await screen.findByText(/grouped by error\. No personal data is stored\./)).textContent;

  it("says how many reports it grouped, with nothing extra when it grouped them all", async () => {
    list.mockResolvedValue(grouped());
    renderTab();
    expect(await summary()).toBe("3 reports, grouped by error. No personal data is stored.");
  });

  it("says it shows the latest 2,000 when it grouped 2,000 of a larger total", async () => {
    list.mockResolvedValue({ ...grouped(), total: 5000, shown: 2000, capped: true });
    renderTab();
    expect(await summary()).toBe(
      "5000 reports (showing the latest 2,000), grouped by error. No personal data is stored.",
    );
  });

  it("says how many it really grouped when reports went away while it read them", async () => {
    list.mockResolvedValue({ ...grouped(), total: 1500, shown: 1000, capped: true });
    renderTab();
    expect(await summary()).toBe(
      "1500 reports (showing the latest 1,000), grouped by error. No personal data is stored.",
    );
    expect(document.body.textContent).not.toContain("2,000");
  });
});

/**
 * This tab answers "did the publish break anything". Its empty answer is an all-clear, so it comes only from an
 * answer: a failed read says so with "Try again", a read still waiting (even offline) shows Loading, and groups already
 * on screen stay when a later refresh fails.
 */
describe("ErrorsTab when its read fails or waits", () => {
  it("shows an error with Try again when the read fails, not the all-clear", async () => {
    list.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load the error reports.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("boom");
    expect(screen.queryByText("No errors reported in this period.")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("reads again on Try again, showing Loading meanwhile, then the groups", async () => {
    let resolve!: (v: unknown) => void;
    list
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(grouped());
    expect(await screen.findByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not the all-clear, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderTab();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(list).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("No errors reported in this period.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows Loading, not the all-clear, for a window picked while offline", async () => {
    const qc = renderTab();
    expect(await screen.findByText("No errors reported in this period.")).toBeTruthy();
    onlineManager.setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "Last hour" }));
    fireEvent.click(screen.getByRole("button", { name: "Server only" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(["superadmin-errors", 1, true])?.fetchStatus).toBe("paused");
    expect(list).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("No errors reported in this period.")).toBeNull();
    expect(screen.queryByText("No server errors reported in this period.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the groups on screen, with no alert, when a later refresh fails", async () => {
    list.mockResolvedValueOnce(grouped()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    expect(screen.getByText("3×")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("says a failed Refresh is showing the last answer, keeping the groups and no alert", async () => {
    let fail!: (e: unknown) => void;
    list
      .mockResolvedValueOnce(grouped())
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const qc = renderTab();
    expect(await screen.findByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    const refresh = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(false);
    fireEvent.click(refresh);
    // The running refresh is visible: the button waits for it.
    await waitFor(() => expect(refresh.disabled).toBe(true));
    await act(async () => {
      fail(new Error("boom"));
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't refresh the error reports. Showing the last answer.",
      ),
    );
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("does not claim a last answer when Refresh fails with nothing on screen", async () => {
    let fail!: (e: unknown) => void;
    list
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    renderTab();
    await screen.findByRole("alert");
    // The toolbar Refresh stays usable beside the error.
    const refresh = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(false);
    fireEvent.click(refresh);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    await act(async () => {
      fail(new Error("boom"));
      await new Promise((r) => setTimeout(r, 0));
    });
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load the error reports.");
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(list).toHaveBeenCalledTimes(2);
    expect(toastError).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("says nothing extra when a Refresh answers", async () => {
    list.mockResolvedValueOnce(grouped()).mockResolvedValueOnce(empty);
    renderTab();
    expect(await screen.findByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("No errors reported in this period.")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    expect(toastError).not.toHaveBeenCalled();
  });
});

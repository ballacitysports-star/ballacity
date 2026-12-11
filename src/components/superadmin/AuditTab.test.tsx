// @vitest-environment jsdom
/**
 * The audit log is where a superadmin checks what was done. A failed read says so and offers "Try again"; it never
 * reads as "No entries." and "0 entries". Rows already on screen stay when a later refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const loadAudit = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminAuditLog: (a: unknown) => loadAudit(a),
}));

import { AuditTab } from "./AuditTab";

const answer = () => ({
  total: 1,
  rows: [
    {
      id: "a1",
      action: "setting.update",
      target_type: "app_setting",
      target_id: "team_chat",
      reason: "pilot",
      created_at: "2026-12-01T10:00:00Z",
      before: null,
      after: null,
      actor_id: "u1",
    },
  ],
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AuditTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  loadAudit.mockReset();
});

describe("AuditTab", () => {
  it("shows an error with Try again when the read fails, not an empty log", async () => {
    loadAudit.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the audit log.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No entries.")).toBeNull();
    expect(screen.queryByText(/entries$/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the rows", async () => {
    let resolve!: (v: unknown) => void;
    loadAudit
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(answer());
    expect(await screen.findByText("setting.update")).toBeTruthy();
    expect(screen.getByText("1 entries")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadAudit).toHaveBeenCalledTimes(2);
  });

  it("says No entries. when the read answers with none", async () => {
    loadAudit.mockResolvedValue({ total: 0, rows: [] });
    renderTab();
    expect(await screen.findByText("No entries.")).toBeTruthy();
    expect(screen.getByText("0 entries")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the rows on screen, with no alert, when a later refresh fails", async () => {
    loadAudit.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("setting.update")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-audit"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadAudit).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-audit", "", 0])?.status).toBe("error");
    expect(screen.getByText("setting.update")).toBeTruthy();
    expect(screen.getByText("1 entries")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

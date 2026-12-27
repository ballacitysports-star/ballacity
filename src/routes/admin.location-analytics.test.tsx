// @vitest-environment jsdom
/**
 * /admin/location-analytics' denial events. A failed read says so and offers "Try again"; it never shows "No events.",
 * a total of 0 or a flat chart, and never the error's own text. With no answer yet (offline included) the page says
 * "Loading…". Events already on screen stay when a later refresh fails. The page's access check is covered in
 * admin-access-check.test.tsx; here it says yes.
 */
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const adminCheck = vi.hoisted(() => vi.fn());
/** The location_denial_events read: answers as postgrest-js does, { data, error }, never throwing. */
const readEvents = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/admin.functions", () => ({ adminCheck: (a: unknown) => adminCheck(a) }));
vi.mock("@/integrations/supabase/client", () => {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.gte = () => q;
  q.order = () => q;
  q.limit = () => readEvents();
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: { user: { id: "staff-1" } } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
      from: (table: string) => {
        if (table !== "location_denial_events") throw new Error(`unexpected read of ${table}`);
        return q;
      },
    },
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route } from "@/routes/admin.location-analytics";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

const ACCESS_KEY = ["admin-check", "staff-1"];
const YES = { isAdmin: true, userId: "staff-1" };
const TITLE = "Couldn't load the denial events.";

const event = {
  id: "e1",
  created_at: new Date().toISOString(),
  reason: "permission_blocked",
  user_id: "u1",
  user_agent: "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
  permission_state: "denied",
  sport: "Basketball",
};
const answered = (rows: unknown[]) => ({ data: rows, error: null });
/** What postgrest-js answers for a failed read: it does not throw. */
const failed = () => ({
  data: null,
  error: { code: "42501", message: "permission denied for table location_denial_events" },
});

/** The page's one denial-events read; its key holds the window's start, which moves with the clock. */
const eventsState = (qc: QueryClient) =>
  qc.getQueryCache().findAll({ queryKey: ["denial-events"] })[0]?.state;

function show({ seedAccess = false } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // An answer the access check already gave, so the page shows its console while offline.
  if (seedAccess) qc.setQueryData(ACCESS_KEY, YES);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  adminCheck.mockReset();
  adminCheck.mockResolvedValue(YES);
  readEvents.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function expectNoCounts() {
  expect(screen.queryByText("Total denials")).toBeNull();
  expect(screen.queryByText("Denials over time by reason")).toBeNull();
  expect(screen.queryByText("Recent events")).toBeNull();
  expect(screen.queryByText("No events.")).toBeNull();
  expect(screen.queryByText("No events in range.")).toBeNull();
}

describe("/admin/location-analytics denial events", () => {
  it("shows an error with Try again when the read fails: no totals, no empty sentence, no error text", async () => {
    readEvents.mockResolvedValue(failed());
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("permission denied");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/permission denied|42501/)).toBeNull();
    expectNoCounts();
    // The page around it stays, filters included.
    expect(screen.getByText("Location denial analytics")).toBeTruthy();
    expect(screen.getByText("Filters")).toBeTruthy();
  });

  it("reads again on Try again, showing Loading meanwhile, then the events", async () => {
    let answer!: (v: unknown) => void;
    readEvents
      .mockResolvedValueOnce(failed())
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(answered([event]));
    expect(await screen.findByText("Total denials")).toBeTruthy();
    expect(screen.getAllByText("permission_blocked").length).toBeGreaterThan(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(readEvents).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, and no totals, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = show({ seedAccess: true });
    expect(await screen.findByText("Location denial analytics")).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: an empty list is not an answer.
    expect(eventsState(qc)?.fetchStatus).toBe("paused");
    expect(readEvents).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoCounts();
  });

  it("keeps the events on screen, with no alert, when a later Refresh fails", async () => {
    readEvents.mockResolvedValueOnce(answered([event])).mockResolvedValueOnce(failed());
    const qc = show();
    expect(await screen.findByText("Total denials")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(eventsState(qc)?.status).toBe("error"));
    expect(readEvents).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Total denials")).toBeTruthy();
    expect(screen.getAllByText("permission_blocked").length).toBeGreaterThan(0);
    expect(screen.queryByText("No events.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("says No events., with no alert, when the read answers with none", async () => {
    readEvents.mockResolvedValue(answered([]));
    show();
    expect(await screen.findByText("Total denials")).toBeTruthy();
    expect(screen.getAllByText("No events.").length).toBe(3);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("charts the reasons per day, the reasons and the browsers", async () => {
    // jsdom lays nothing out, and a chart without room draws nothing.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(552);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 552, 238),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    // The clock stands still on the day of the events, also when this runs at midnight.
    vi.setSystemTime(event.created_at);
    readEvents.mockResolvedValue(
      answered([
        event,
        { ...event, id: "e2" },
        { ...event, id: "e3", reason: "timeout", user_agent: "Mozilla/5.0 Firefox/121.0" },
      ]),
    );
    show();
    const card = async (title: string) =>
      (await screen.findByText(title)).parentElement!.nextElementSibling!;
    const names = (el: Element) =>
      [...el.querySelectorAll("svg text")].map((t) => t.textContent).filter((t) => /\D/.test(t!));

    const days = await card("Denials over time by reason");
    expect(names(days)).toHaveLength(30);
    expect(names(days).at(-1)).toBe(event.created_at.slice(5, 10));
    // One line for each of the seven reasons.
    expect(days.querySelectorAll("path[stroke-width='2']")).toHaveLength(7);
    // The last day, today, is on the plot's right edge.
    fireEvent.mouseMove(days.querySelector("svg")!, { clientX: 44 + 500, clientY: 60 });
    expect(screen.getByText("permission_blocked : 2")).toBeTruthy();
    expect(screen.getByText("timeout : 1")).toBeTruthy();
    expect(screen.getByText("unsupported : 0")).toBeTruthy();

    const reasons = await card("Totals by reason");
    expect(names(reasons)).toEqual(["permission_blocked", "timeout"]);
    expect(reasons.querySelector("svg text")!.getAttribute("transform")).toContain("rotate");
    expect(reasons.querySelectorAll("rect")).toHaveLength(2);
    const browsers = await card("Totals by browser");
    expect(names(browsers).sort()).toEqual(["Chrome", "Firefox"]);
    expect(browsers.querySelectorAll("rect")).toHaveLength(2);
  });
});

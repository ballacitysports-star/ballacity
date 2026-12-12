// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { NO_STAFF_ACCESS, type StaffAccess } from "@/lib/staff";

/**
 * MaintenanceGate and the staff read. During maintenance, on an app page, only a staff answer lets an account through:
 * a member never sees the app while the read is pending, waits offline or has failed. A staff answer held for this
 * account (the read is keyed by the account) still lets it through when a later refresh fails. A failed read with no
 * staff answer shows the maintenance screen, unchanged, plus "Couldn't check your staff access" with Try again. With
 * maintenance off, or on a page that stays open, the app shows at once, with no wait on the read. The real
 * useStaffAccess runs here, with the server function faked.
 */

const h = vi.hoisted(() => ({
  pathname: "/feed",
  config: { enabled: true, message: "" },
  user: { id: "staff-1" } as { id: string } | null,
  fetch: vi.fn(),
  appRenders: 0,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: h.pathname } }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { value: h.config }, error: null }) }),
      }),
    }),
  },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: h.user, loading: false }) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/staff.functions", () => ({ getMyStaffAccess: () => h.fetch() }));

import { MaintenanceGate } from "./MaintenanceGate";

const ADMIN: StaffAccess = { isSuperadmin: false, isAdmin: true, isModerator: false };
const BACK_SOON = "We'll be right back";
const DEFAULT_MESSAGE =
  "BallaCity is getting some upgrades. Games, messages and profiles will be back shortly.";
const COULD_NOT_CHECK = "Couldn't check your staff access";
const failure = () => new Error("is_superadmin failed");

function App() {
  h.appRenders++;
  return <p>App page</p>;
}

let client: QueryClient;
function tree() {
  return (
    <QueryClientProvider client={client}>
      <MaintenanceGate>
        <App />
      </MaintenanceGate>
    </QueryClientProvider>
  );
}

function show(config = { enabled: true, message: "" }) {
  h.config = config;
  // The staff read's own retry: 1 applies; the client only makes the retry's delay quick.
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  // The maintenance setting is already read, so the staff read is what is under test.
  client.setQueryData(["maintenance-config"], config);
  return render(tree());
}

/** A read that answers when told to. */
function pendingRead() {
  let resolve!: (v: StaffAccess) => void;
  const promise = new Promise<StaffAccess>((r) => (resolve = r));
  return { promise, resolve };
}

/** The maintenance screen with its own text and links, as before. */
function expectMaintenanceScreen(message = DEFAULT_MESSAGE) {
  expect(screen.getByRole("heading", { name: BACK_SOON })).toBeTruthy();
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.getByText("Home").closest("a")?.getAttribute("href")).toBe("/");
  expect(screen.getByText("Staff sign in").closest("a")?.getAttribute("href")).toBe("/auth");
}

async function refresh() {
  await act(async () => {
    await client.refetchQueries({ queryKey: ["staff-access", "staff-1"] });
  });
}

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(true);
  h.pathname = "/feed";
  h.user = { id: "staff-1" };
  h.appRenders = 0;
  h.fetch.mockReset();
});

describe("MaintenanceGate during maintenance, on an app page", () => {
  it("shows Loading…, never the app, while the staff read is pending", async () => {
    h.fetch.mockReturnValue(new Promise(() => {}));
    show();

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText(BACK_SOON)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.appRenders).toBe(0);
  });

  it("shows Loading…, never the app, while the staff read waits offline", async () => {
    onlineManager.setOnline(false);
    h.fetch.mockResolvedValue(NO_STAFF_ACCESS);
    show();

    await waitFor(() =>
      expect(client.getQueryState(["staff-access", "staff-1"])?.fetchStatus).toBe("paused"),
    );
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText(BACK_SOON)).toBeNull();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.appRenders).toBe(0);
  });

  it("shows the maintenance screen plus 'couldn't check' on a failed first read; Try again lets staff in", async () => {
    h.fetch
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure())
      .mockResolvedValueOnce(ADMIN);
    show();

    expect(await screen.findByText(COULD_NOT_CHECK)).toBeTruthy();
    expectMaintenanceScreen();
    expect(screen.getByText("It's usually temporary — try again in a moment.")).toBeTruthy();
    expect(screen.queryByText(/is_superadmin failed/)).toBeNull();
    expect(h.appRenders).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("App page")).toBeTruthy();
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(BACK_SOON)).toBeNull();
  });

  it("keeps a custom maintenance message, with 'couldn't check' below it, on a failed first read", async () => {
    h.fetch.mockRejectedValueOnce(failure()).mockRejectedValueOnce(failure());
    show({ enabled: true, message: "Back at 6pm" });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(COULD_NOT_CHECK);
    expectMaintenanceScreen("Back at 6pm");
    expect(screen.queryByText(DEFAULT_MESSAGE)).toBeNull();
    const message = screen.getByText("Back at 6pm");
    expect(message.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(h.appRenders).toBe(0);
  });

  it("keeps a member on the maintenance screen when Try again answers no", async () => {
    h.fetch
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure())
      .mockResolvedValueOnce(NO_STAFF_ACCESS);
    show();

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText(COULD_NOT_CHECK)).toBeNull());
    expectMaintenanceScreen();
    expect(h.appRenders).toBe(0);
  });

  it("says Retrying… with the button disabled while Try again runs after a member's refresh failed", async () => {
    h.fetch
      .mockResolvedValueOnce(NO_STAFF_ACCESS)
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure());
    show();
    expect(await screen.findByText(BACK_SOON)).toBeTruthy();
    await refresh();
    expect(await screen.findByText(COULD_NOT_CHECK)).toBeTruthy();

    const read = pendingRead();
    h.fetch.mockReturnValueOnce(read.promise);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const retrying = await screen.findByRole("button", { name: "Retrying…" });
    expect((retrying as HTMLButtonElement).disabled).toBe(true);
    expectMaintenanceScreen();

    await act(async () => read.resolve(NO_STAFF_ACCESS));
    await waitFor(() => expect(screen.queryByText(COULD_NOT_CHECK)).toBeNull());
    expectMaintenanceScreen();
    expect(h.appRenders).toBe(0);
  });

  it("lets staff with an answer held for this account through, even after a refresh fails", async () => {
    h.fetch
      .mockResolvedValueOnce(ADMIN)
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure());
    show();
    expect(await screen.findByText("App page")).toBeTruthy();

    await refresh();
    await waitFor(() =>
      expect(client.getQueryState(["staff-access", "staff-1"])?.status).toBe("error"),
    );
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByText("App page")).toBeTruthy();
    expect(screen.queryByText(BACK_SOON)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not let the next account through on the previous account's answer", async () => {
    h.fetch.mockResolvedValueOnce(ADMIN);
    const view = show();
    expect(await screen.findByText("App page")).toBeTruthy();

    const read = pendingRead();
    h.fetch.mockReturnValueOnce(read.promise);
    h.user = { id: "member-2" };
    view.rerender(tree());
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText("App page")).toBeNull();

    await act(async () => read.resolve(NO_STAFF_ACCESS));
    expect(await screen.findByText(BACK_SOON)).toBeTruthy();
    expect(screen.queryByText("App page")).toBeNull();
  });

  it("gives a member the maintenance screen, with no staff error", async () => {
    h.fetch.mockResolvedValueOnce(NO_STAFF_ACCESS);
    show();

    expect(await screen.findByText(BACK_SOON)).toBeTruthy();
    expectMaintenanceScreen();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.appRenders).toBe(0);
  });

  it("gives a signed-out visitor the maintenance screen at once, with no staff read", () => {
    h.user = null;
    show();

    expectMaintenanceScreen();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.appRenders).toBe(0);
  });
});

describe("MaintenanceGate with no new wait", () => {
  it("shows the app at once when maintenance is off, while the staff read is pending", () => {
    h.fetch.mockReturnValue(new Promise(() => {}));
    show({ enabled: false, message: "" });

    expect(screen.getByText("App page")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(BACK_SOON)).toBeNull();
  });

  it.each(["/", "/admin", "/staff", "/superadmin"])(
    "shows %s at once during maintenance, while the staff read is pending",
    (pathname) => {
      h.pathname = pathname;
      h.fetch.mockReturnValue(new Promise(() => {}));
      show();

      expect(screen.getByText("App page")).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByText(BACK_SOON)).toBeNull();
    },
  );
});

// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NO_STAFF_ACCESS, type StaffAccess } from "@/lib/staff";

/**
 * /staff, the one staff sign-in. A failed role read is neither a "no" nor a tier: with no answer held, the page shows
 * "We couldn't verify your access right now." with Try again, as the dashboards do, never "No staff access" (which
 * tells a real staff member their role is gone) and no trip to a dashboard. "No staff access" is only for a read that
 * answered no. With no answer yet, offline included, it says it is checking.
 */

const navigate = vi.hoisted(() => vi.fn());
const h = vi.hoisted(() => ({
  search: {} as { choose?: boolean },
  user: { id: "staff-1" } as { id: string } | null,
  staff: {
    access: { isSuperadmin: false, isAdmin: false, isModerator: false },
    loading: false,
    failed: false,
    retry: vi.fn(),
    retrying: false,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => h.search }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useRouter: () => ({ navigate }),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: h.user, loading: false }) }));
vi.mock("@/hooks/use-staff-access", () => ({ useStaffAccess: () => h.staff }));

import { Route } from "@/routes/staff";

const StaffPage = (Route as unknown as { options: { component: () => ReactElement } }).options
  .component;

const COULD_NOT_VERIFY = "We couldn't verify your access right now.";
const SUPERADMIN: StaffAccess = { isSuperadmin: true, isAdmin: false, isModerator: false };
const ADMIN: StaffAccess = { isSuperadmin: false, isAdmin: true, isModerator: false };

function show(staff: Partial<typeof h.staff>) {
  Object.assign(h.staff, staff);
  return render(<StaffPage />);
}

afterEach(() => {
  cleanup();
  navigate.mockReset();
  h.staff.retry.mockReset();
  h.search = {};
  h.user = { id: "staff-1" };
  Object.assign(h.staff, {
    access: NO_STAFF_ACCESS,
    loading: false,
    failed: false,
    retrying: false,
  });
});

describe("/staff", () => {
  it("shows 'couldn't verify' with Try again when the read failed: not 'No staff access', no dispatch", () => {
    show({ access: NO_STAFF_ACCESS, failed: true });

    expect(screen.getByRole("alert").textContent).toContain(COULD_NOT_VERIFY);
    expect(screen.queryByText("No staff access")).toBeNull();
    expect(screen.queryByText(/ask a superadmin/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(h.staff.retry).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says Retrying… with the button disabled while Try again runs", () => {
    show({ access: NO_STAFF_ACCESS, failed: true, retrying: true });

    const button = screen.getByRole("button", { name: "Retrying…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.queryByText("No staff access")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says 'No staff access' only when the read answered no", () => {
    show({ access: NO_STAFF_ACCESS, failed: false });

    expect(screen.getByText("No staff access")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says it is checking while there is no answer yet (offline included)", () => {
    show({ access: NO_STAFF_ACCESS, loading: true });

    expect(screen.getByRole("status").textContent).toBe("Checking your staff access…");
    expect(screen.queryByText("No staff access")).toBeNull();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("sends a superadmin to the control center", () => {
    show({ access: SUPERADMIN });

    expect(navigate).toHaveBeenCalledWith({ to: "/superadmin", replace: true });
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
  });

  it("still dispatches on the answer held for this account after a failed refresh: the dashboard checks again", () => {
    show({ access: ADMIN, failed: true });

    expect(navigate).toHaveBeenCalledWith({ to: "/admin", replace: true });
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(screen.queryByText("No staff access")).toBeNull();
  });

  it("offers staff sign-in when signed out", () => {
    h.user = null;
    show({ access: NO_STAFF_ACCESS, failed: false });

    expect(screen.getByText("Sign in as staff").closest("a")?.getAttribute("href")).toBe("/auth");
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  navigate: vi.fn(),
  eq: vi.fn(),
}));
// One user object, as useAuth publishes: a new one on every render would restart the check each time.
const auth = vi.hoisted(() => ({ user: { id: "u1" }, loading: false }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/lib/age-verification", () => ({
  useMyAgeStatus: () => ({ data: { cohort: "adult" }, isPending: false }),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => {
  const query = {
    select: () => query,
    eq: (...a: unknown[]) => {
      h.eq(...a);
      return query;
    },
    abortSignal: () => query,
    maybeSingle: () => h.read(),
  };
  return {
    supabase: {
      from: () => query,
      auth: { signOut: vi.fn(), updateUser: vi.fn(), getUser: vi.fn() },
    },
  };
});

import { AccountTypeScreen } from "./AccountTypeScreen";

const PICKER = "Where do you want to start?";
const FAILED = { data: null, error: { code: "PGRST003", message: "Timed out" } };

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
});
afterEach(cleanup);

describe("AccountTypeScreen's check for a type already set", () => {
  it("does not offer the cards when the read fails: it says it is trying again, and leaves once the type is read", async () => {
    h.read.mockResolvedValueOnce(FAILED).mockResolvedValue({
      data: { account_type: "team" },
      error: null,
    });
    const onAlreadySet = vi.fn();
    render(<AccountTypeScreen onAlreadySet={onAlreadySet} />);

    expect(await screen.findByText("Couldn't check your account yet. Trying again…")).toBeTruthy();
    expect(screen.queryByText(PICKER)).toBeNull();

    await waitFor(() => expect(onAlreadySet).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(PICKER)).toBeNull();
  });

  it("treats a read that throws the same way", async () => {
    h.read.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({
      data: { account_type: null },
      error: null,
    });
    render(<AccountTypeScreen onAlreadySet={vi.fn()} />);

    expect(await screen.findByText("Couldn't check your account yet. Trying again…")).toBeTruthy();
    expect(screen.queryByText(PICKER)).toBeNull();
    // The retry answers "no type": now the cards show.
    expect(await screen.findByText(PICKER, undefined, { timeout: 3_000 })).toBeTruthy();
  });

  it("offers the cards when the read answers that there is no type", async () => {
    h.read.mockResolvedValue({ data: { account_type: null }, error: null });
    render(<AccountTypeScreen />);
    expect(await screen.findByText(PICKER)).toBeTruthy();
    expect(screen.queryByText(/Trying again/)).toBeNull();
    expect(h.eq).toHaveBeenCalledWith("id", "u1");
  });

  it("leaves for the feed when the account already has a type", async () => {
    h.read.mockResolvedValue({ data: { account_type: "player" }, error: null });
    render(<AccountTypeScreen />);
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: "/feed", replace: true }));
    expect(screen.queryByText(PICKER)).toBeNull();
  });
});

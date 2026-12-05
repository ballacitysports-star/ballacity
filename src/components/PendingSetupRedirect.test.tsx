// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tabs send a member whose team, trainer or gym registration is unfinished to the finish-setup screen, whose
 * "Continue as a player instead" turns the account into a player account. A failed read of the member's profiles must
 * never send a member who has that profile there.
 */
type Res = { data: unknown; error: { message: string } | null };
const ok = (data: unknown): Res => ({ data, error: null });
const failed = (): Res => ({ data: null, error: { message: "network down" } });

const state = vi.hoisted(() => ({
  rows: null as unknown,
  me: null as unknown,
  ownedTeams: null as unknown,
  teamsByRef: null as unknown,
  navigate: (() => undefined) as (to: unknown) => void,
}));

vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => ({
    select: (cols: string) => {
      const result = (): Res => {
        if (table === "account_profiles") return state.rows as Res;
        if (table === "profiles") return state.me as Res;
        if (table === "teams")
          return (cols === "id, kind" ? state.ownedTeams : state.teamsByRef) as Res;
        return ok([]);
      };
      const c: Record<string, unknown> = {};
      for (const m of ["eq", "in", "order"]) c[m] = () => c;
      c.maybeSingle = async () => {
        const r = result();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      };
      c.then = (resolve: (r: Res) => unknown) => resolve(result());
      return c;
    },
    insert: () => ({ select: () => ({ maybeSingle: async () => ok({ id: "new-row" }) }) }),
    update: () => ({ eq: async () => ({ error: null }) }),
  });
  return { supabase: { from } };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));

import { myProfilesKey } from "@/lib/account-profiles";
import { PendingSetupRedirect } from "./PendingSetupRedirect";

const PLAYER_ROW = { id: "p-1", kind: "player", ref_id: null, created_at: "2026-09-11" };
const TRAINER_ROW = { id: "t-1", kind: "trainer", ref_id: "c-john", created_at: "2026-10-23" };
const navigate = vi.fn();
let qc: QueryClient;

beforeEach(() => {
  navigate.mockReset();
  state.navigate = navigate;
  // A trainer acting as the trainer profile; every read answers.
  state.rows = ok([PLAYER_ROW, TRAINER_ROW]);
  state.me = ok({
    display_name: "BallaCity",
    active_profile_id: "t-1",
    default_profile_id: null,
    account_type: "trainer",
  });
  state.ownedTeams = ok([{ id: "c-john", kind: "coach" }]);
  state.teamsByRef = ok([
    { id: "c-john", name: "John Ohtani", handle: "john", avatar: "", avatar_url: null },
  ]);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(cleanup);

function renderRedirect() {
  render(
    <QueryClientProvider client={qc}>
      <PendingSetupRedirect />
    </QueryClientProvider>,
  );
}

/** Waits until the profiles query has settled after `updates` of either kind. */
async function settled(updates: number) {
  await waitFor(() => {
    const s = qc.getQueryState(myProfilesKey("u1"));
    expect((s?.dataUpdateCount ?? 0) + (s?.errorUpdateCount ?? 0)).toBe(updates);
    expect(s?.fetchStatus).toBe("idle");
  });
}

describe("PendingSetupRedirect after a failed read", () => {
  it("a trainer whose listing lookup fails on a refetch stays where they are", async () => {
    renderRedirect();
    await settled(1);
    state.teamsByRef = failed();
    await act(() => qc.refetchQueries({ queryKey: myProfilesKey("u1") }));
    await settled(2);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer whose profile rows and owned teams fail on a refetch stays where they are", async () => {
    renderRedirect();
    await settled(1);
    state.rows = failed();
    state.ownedTeams = failed();
    await act(() => qc.refetchQueries({ queryKey: myProfilesKey("u1") }));
    await settled(2);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer whose first read fails is not sent to the finish-setup screen", async () => {
    state.teamsByRef = failed();
    renderRedirect();
    await settled(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer registration that really is unfinished still goes to the finish-setup screen", async () => {
    state.rows = ok([PLAYER_ROW]);
    state.me = ok({ ...(state.me as { data: object }).data, active_profile_id: "p-1" });
    state.ownedTeams = ok([]);
    state.teamsByRef = ok([]);
    renderRedirect();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: "/trainers/create",
        search: { finish: 1 },
        replace: true,
      }),
    );
  });
});

// @vitest-environment jsdom
/**
 * The Parent Center's "Needs your approval" card. A failed read of the children's team invites and game requests, or
 * a read paused offline, used to say "Nothing waiting — …", so a guardian was told nothing needed them while a child
 * waited on their answer. The card now says Loading… until the read answers, shows an error with Try again after a
 * failed read, and says "Nothing waiting" only for a read that answered with none. A failed join-policy read is an
 * error too, never a request shown as the guardian's answer alone, and so is a failed read of the host's removals.
 * The children read is held to the same rule: no answer yet (offline included) says Loading…, a failed one offers Try
 * again, and the card is hidden only for a read that answered with no children. Rendered with the real hooks, the
 * database and the children read faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };

const db = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  /** Tables whose read fails, with the error each answers. */
  failing: {} as Record<string, unknown>,
  /** Answers for the next reads of a table, in order, before `failing` or `rows`. */
  next: {} as Record<string, (Answer | Promise<Answer>)[]>,
  policy: (_gameId: string): Answer => ({ data: [{ requires_approval: true }], error: null }),
  reads: [] as string[],
  /** The guardian's children read (listMyChildren). */
  listMyChildren: (async () => [{ childUserId: "kid", displayName: "Kid Smith" }]) as () => Promise<
    unknown[]
  >,
  childReads: 0,
}));

vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "in", "eq", "is", "gt", "order"]) q[m] = () => q;
    q.then = (ok: (v: Answer) => unknown, ko: (e: unknown) => unknown) => {
      db.reads.push(table);
      const queued = db.next[table]?.shift();
      const answer: Answer | Promise<Answer> =
        queued ??
        (db.failing[table]
          ? { data: null, error: db.failing[table] }
          : { data: db.rows[table] ?? [], error: null });
      return Promise.resolve(answer).then(ok, ko);
    };
    return q;
  };
  const rpc = (_name: string, args: { _game_id: string }) =>
    Promise.resolve(db.policy(args._game_id));
  return { supabase: { from, rpc } };
});
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "g1" }, loading: false }) }));
vi.mock("@/lib/child-safety.functions", () => ({
  listMyChildren: () => {
    db.childReads += 1;
    return db.listMyChildren();
  },
}));
vi.mock("@/lib/team-waivers", () => ({ fetchWaiverRequirement: vi.fn(async () => null) }));
vi.mock("@/components/team/SignWaiverDialog", () => ({ SignWaiverDialog: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GuardianApprovalsDashboard } from "./GuardianApprovalsDashboard";

const NOTHING_WAITING = /Nothing waiting/;
const TITLE = "Couldn't load approvals.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";
const GUARDIAN_ONLY_LINE = "This game doesn't need the host's approval, so it's up to you.";
const RAW = { code: "42501", message: "permission denied for table team_invites" };

const INVITE = {
  id: "i1",
  team_id: "t1",
  invitee_id: "kid",
  role: "player",
  message: null,
  expires_at: "2099-01-01T00:00:00Z",
  created_at: "2026-10-26T09:00:00Z",
};
const OPEN_REQUEST = {
  id: "r-open",
  game_id: "g-open",
  player_id: "kid",
  message: null,
  created_at: "2026-10-26T12:00:00Z",
  status: "pending",
  idempotency_key: "guardian-only:g-open",
};

function seed() {
  db.rows = {
    team_invites: [INVITE],
    join_requests: [OPEN_REQUEST],
    teams: [{ id: "t1", name: "Hawks" }],
    hosted_games: [{ id: "g-open", title: "Open Run", date: "2026-10-30T18:00:00Z" }],
    game_removals: [],
  };
  db.policy = (id) => ({ data: [{ requires_approval: id !== "g-open" }], error: null });
}

/** The app's client defaults (three retries), with no backoff. */
function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <GuardianApprovalsDashboard />
    </QueryClientProvider>,
  );
  return qc;
}

/** Lets React Query's later tasks (retries, notifications) run inside act. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

function expectNoItems() {
  expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
  expect(screen.queryByText(/Hawks/)).toBeNull();
  expect(screen.queryByText(/Open Run/)).toBeNull();
  expect(screen.queryByText(GUARDIAN_ONLY_LINE)).toBeNull();
  expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
}

beforeEach(() => {
  seed();
  db.failing = {};
  db.next = {};
  db.reads = [];
  db.listMyChildren = async () => [{ childUserId: "kid", displayName: "Kid Smith" }];
  db.childReads = 0;
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("GuardianApprovalsDashboard: answers", () => {
  it("lists the invites and requests from the answer, as before", async () => {
    renderCard();
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    expect(screen.getByText("Kid Smith wants to join Open Run")).toBeTruthy();
    expect(screen.getByText(GUARDIAN_ONLY_LINE)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Approve/ })).toHaveLength(2);
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the host has to agree too for a child the host removed from the open game", async () => {
    db.rows.game_removals = [{ game_id: "g-open", user_id: "kid" }];
    renderCard();
    expect(await screen.findByText("Kid Smith wants to join Open Run")).toBeTruthy();
    expect(
      screen.getByText("The host removed Kid Smith from this game, so the host has to agree too."),
    ).toBeTruthy();
    expect(screen.queryByText(GUARDIAN_ONLY_LINE)).toBeNull();
  });

  it('says "Nothing waiting" only for a read that answered with none', async () => {
    db.rows.team_invites = [];
    db.rows.join_requests = [];
    renderCard();
    expect(await screen.findByText(NOTHING_WAITING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says Loading…, not Nothing waiting, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    renderCard();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(db.reads).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoItems();
  });
});

describe("GuardianApprovalsDashboard: a failed read", () => {
  it.each(["team_invites", "join_requests", "teams", "hosted_games"])(
    "a failed %s read shows an error with Try again, never Nothing waiting",
    async (table) => {
      db.failing[table] = RAW;
      renderCard();
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(TITLE);
      expect(alert.textContent).toContain(DESCRIPTION);
      expect(alert.className).toContain("py-5");
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(screen.queryByText(/permission denied/)).toBeNull();
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(screen.queryByText(/A team|A game/)).toBeNull();
      expectNoItems();
    },
  );

  it("says Loading… while it retries", async () => {
    let fail!: (a: Answer) => void;
    db.next.team_invites = [{ data: null, error: RAW }, new Promise<Answer>((r) => (fail = r))];
    db.failing.team_invites = RAW;
    renderCard();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoItems();
    fail({ data: null, error: RAW });
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("a failed join-policy read is an error, never a request shown as the guardian's answer alone", async () => {
    db.policy = () => ({ data: null, error: { code: "PGRST301", message: "JWT expired" } });
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(screen.queryByText(/JWT expired/)).toBeNull();
    expectNoItems();
  });

  it("a failed removals read is an error, never a request shown as the guardian's answer alone", async () => {
    db.rows.game_removals = [{ game_id: "g-open", user_id: "kid" }];
    db.failing.game_removals = {
      code: "42501",
      message: "permission denied for table game_removals",
    };
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/permission denied/)).toBeNull();
    expect(screen.queryByText(/The host removed/)).toBeNull();
    expectNoItems();
  });

  it("reads again on Try again, then lists the answer", async () => {
    db.failing.team_invites = RAW;
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    delete db.failing.team_invites;
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the list on screen, with no alert, when a later refresh fails", async () => {
    const qc = renderCard();
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    db.failing.team_invites = RAW;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["guardian-approvals"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    expect(qc.getQueryState(["guardian-approvals", ["kid"]])?.status).toBe("error");
    expect(screen.getByText("Kid Smith → Hawks")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
  });
});

describe("GuardianApprovalsDashboard: the children read", () => {
  const HEADING = "Needs your approval";

  it("says Loading… while the children read has not answered", async () => {
    let answer!: (kids: unknown[]) => void;
    db.listMyChildren = () => new Promise<unknown[]>((r) => (answer = r));
    renderCard();
    await settle();
    expect(screen.getByText(HEADING)).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(db.reads).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoItems();
    answer([{ childUserId: "kid", displayName: "Kid Smith" }]);
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says Loading…, never Nothing waiting, before the children read answers, even with an empty list cached", async () => {
    let answer!: (kids: unknown[]) => void;
    db.listMyChildren = () => new Promise<unknown[]>((r) => (answer = r));
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    // An empty approvals answer for "no children" must not stand in for the children read.
    qc.setQueryData(["guardian-approvals", []], { invites: [], requests: [] });
    render(
      <QueryClientProvider client={qc}>
        <GuardianApprovalsDashboard />
      </QueryClientProvider>,
    );
    await settle();
    expect(screen.getByText(HEADING)).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoItems();
    answer([{ childUserId: "kid", displayName: "Kid Smith" }]);
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
  });

  it("says Loading…, not nothing, while offline before the children read answers", async () => {
    onlineManager.setOnline(false);
    renderCard();
    await settle();
    expect(screen.getByText(HEADING)).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(db.childReads).toBe(0);
    expect(db.reads).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoItems();
  });

  it("shows an error with Try again after a failed children read, then reads the children again", async () => {
    db.listMyChildren = async () => {
      throw new Error("permission denied for table guardian_links");
    };
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.className).toContain("py-5");
    expect(screen.queryByText(/permission denied/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(db.reads).toEqual([]);
    expectNoItems();

    const before = db.childReads;
    db.listMyChildren = async () => [{ childUserId: "kid", displayName: "Kid Smith" }];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    expect(db.childReads).toBe(before + 1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is hidden for a children read that answered with none", async () => {
    db.listMyChildren = async () => [];
    renderCard();
    await settle();
    expect(db.childReads).toBe(1);
    expect(screen.queryByText(HEADING)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(db.reads).toEqual([]);
    expectNoItems();
  });

  it("lists the approvals once the children read answers with a child", async () => {
    renderCard();
    expect(await screen.findByText("Kid Smith → Hawks")).toBeTruthy();
    expect(screen.getByText(HEADING)).toBeTruthy();
    expect(db.childReads).toBe(1);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

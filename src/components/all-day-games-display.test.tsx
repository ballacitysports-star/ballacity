// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Game } from "@/lib/sample-data";

/**
 * Every list a game is in, with an all-day game: its day and "All day" (or the day alone where no time is shown), never
 * a clock time, and the same day for a viewer in any zone. A timed game reads as before.
 */
type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock("@/integrations/supabase/client", () => {
  // Rows carry only the columns that were asked for, so a read that forgets all_day shows a clock time here too.
  const pass = (row: Row, clause: string) => {
    const [col, op, ...rest] = clause.split(".");
    const value = rest.join(".");
    if (op === "gte") return String(row[col!]) >= value;
    if (op === "is") return String(row[col!] ?? null) === value;
    throw new Error(`filter ${clause}`);
  };
  const query = (table: string) => {
    let columns = "*";
    const filters: ((r: Row) => boolean)[] = [];
    const only = (r: Row, list: string): Row =>
      list === "*"
        ? r
        : Object.fromEntries(
            // "id, date, game:hosted_games(id,date)": an embedded row has its own columns.
            [...list.matchAll(/([a-z_]+)(?::[a-z_]+\(([^)]*)\))?/g)].map(([, col, embedded]) => [
              col,
              embedded ? only(r[col!] as Row, embedded) : (r[col!] ?? null),
            ]),
          );
    const rows = () =>
      (db.tables[table] ?? [])
        .filter((r) => filters.every((f) => f(r)))
        .map((r) => only(r, columns));
    const q: Record<string, unknown> = {};
    const add = (f: (c: string, v: never) => (r: Row) => boolean) => (c: string, v: never) => {
      filters.push(f(c, v));
      return q;
    };
    Object.assign(q, {
      select: (c: string) => {
        columns = c;
        return q;
      },
      order: () => q,
      limit: () => q,
      eq: add((c, v) => (r) => r[c] === v),
      in: add((c, v) => (r) => (v as unknown[]).includes(r[c])),
      is: add((c, v) => (r) => (r[c] ?? null) === v),
      gt: add((c, v) => (r) => (r[c] as number) > (v as number)),
      gte: add((c, v) => (r) => (r[c] as string) >= (v as string)),
      lte: add((c, v) => (r) => (r[c] as string) <= (v as string)),
      or: (list: string) => {
        filters.push((r) => list.split(/,(?=[a-z_]+\.)/).some((clause) => pass(r, clause)));
        return q;
      },
      then: (done: (a: unknown) => unknown) =>
        Promise.resolve({ data: rows(), error: null }).then(done),
    });
    return q;
  };
  return {
    supabase: {
      from: query,
      auth: { getUser: async () => ({ data: { user: { id: "me" } }, error: null }) },
      rpc: async () => ({ data: [], error: null }),
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
  createServerFn: () => {
    const b: Record<string, unknown> = {};
    for (const m of ["middleware", "inputValidator", "validator", "handler"]) b[m] = () => b;
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, loading: false }) }));
vi.mock("@/hooks/use-parent-mode", () => ({
  useParentMode: () => ({ isParentMode: true, loading: false }),
}));
vi.mock("@/lib/messages", () => ({ listMyConversations: async () => [] }));
vi.mock("@/lib/games-store", () => ({ useIsJoined: () => false }));
vi.mock("@/lib/game-participants-store", () => ({ useLiveParticipantCount: () => undefined }));
vi.mock("@/lib/game-host", () => ({ useGameHost: () => null }));
vi.mock("@/lib/hosted-games-store", () => ({
  fetchHostedGamesForOrg: async () => db.tables.org_games ?? [],
  hideGameFromOrg: vi.fn(),
}));
vi.mock("@/components/GameDistance", () => ({ GamePlaceDistance: () => null }));
vi.mock("@/components/MediaImage", () => ({ MediaImage: () => null }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/components/venue/VenueBadge", () => ({ VenueBadge: () => null }));
vi.mock("@/components/layout/BackHeader", () => ({ BackHeader: () => null }));
vi.mock("@/components/child/GuardianVideoUploadDialog", () => ({
  GuardianVideoUploadDialog: () => null,
}));
vi.mock("@/components/child/ParentPortalSections", () => ({ ParentPortalSections: () => null }));
vi.mock("@/components/child/ChildTryoutsSection", () => ({ ChildTryoutsSection: () => null }));
vi.mock("@/lib/guardian-activity.functions", () => ({
  listChildrenActivity: async () => db.tables.kids ?? [],
  cancelChildGame: vi.fn(),
}));

const { CityListingsView } = await import("@/components/city/CityListingsView");
const { ChildrenActivitySection } = await import("@/components/child/ChildrenActivitySection");
const { FacilityEventsSection } = await import("@/components/org/FacilityEventsSection");
const { GameInvitationsSection } = await import("@/components/players/GameInvitationsSection");
const { GameListRow } = await import("@/components/GameListRow");
const { KidsUpcomingSection } = await import("@/components/home/KidsUpcomingSection");
const { PlayerPassportView } = await import("@/components/players/PlayerPassportSection");
const { SeriesSessionsStrip } = await import("@/components/SeriesSessionsStrip");
const { UnpaidPlayersPanel } = await import("@/components/payments/UnpaidPlayersPanel");
const { listMyBusyBlocks } = await import("@/lib/availability-conflicts");
const { useNeedsAction } = await import("@/lib/use-needs-action");

const ny = (day: number, time: string) => Date.parse(`2026-12-${day}T${time}:00-05:00`);
/** Saturday, December 19: all day, and from 6 to 7 PM. */
const ALL_DAY = "2026-12-19T05:00:00.000Z";
const EVENING = "2026-12-19T23:00:00.000Z";
const CLOCK = /\d{1,2}:\d{2}|\b\d{1,2} ?[AP]M\b/;

const row = (allDay: boolean, over: Row = {}): Row => ({
  id: "g1",
  title: "Open run",
  sport: "Basketball",
  date: allDay ? ALL_DAY : EVENING,
  duration: allDay ? "1440 min" : "60 min",
  ends_at: null,
  all_day: allDay,
  timezone: "America/New_York",
  location: "Main gym",
  neighborhood: "",
  host_id: "me",
  price: 10,
  skill: "Any",
  ...over,
});
const asGame = (r: Row) =>
  ({
    ...r,
    allDay: r.all_day,
    host: { name: "Sam" },
    maxPlayers: 10,
    joined: 2,
  }) as unknown as Game;
const kid = (r: Row) => {
  const game = { gameId: r.id, title: r.title, sport: r.sport, date: r.date, allDay: r.all_day };
  const upcoming = [{ ...game, location: null, status: "joined", cancelCutoffMin: 0 }];
  const none = { teams: [], recent: [], invites: [], waivers: [], updates: [], tryouts: [] };
  return { childUserId: "k1", name: "Maya", avatarUrl: null, upcoming, ...none };
};

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const PLACES: Record<string, (r: Row) => ReactElement> = {
  "a city page": (r) => (
    <CityListingsView
      city={{ slug: "nyc", name: "New York", state: "NY" } as never}
      listings={{ games: [r], teams: [], gyms: [], trainers: [] } as never}
    />
  ),
  "the games list": (r) => <GameListRow game={asGame(r)} />,
  "a gym's events": (r) => {
    db.tables.org_games = [asGame(r) as never];
    return <FacilityEventsSection orgId="o1" canPost={false} />;
  },
  "a player's passport": (r) => (
    <PlayerPassportView
      passport={
        {
          teams: [],
          accolades: [],
          upcomingRuns: [{ ...r, allDay: r.all_day, orgId: null }],
        } as never
      }
    />
  ),
  "the kids on Home": (r) => {
    db.tables.kids = [kid(r)];
    return <KidsUpcomingSection />;
  },
  "the kids in the Parent Center": (r) => {
    db.tables.kids = [kid(r)];
    return <ChildrenActivitySection />;
  },
  "the invitations": (r) => {
    db.tables.game_invites = [
      {
        id: "i1",
        game_id: "g1",
        invitee_id: "me",
        status: "pending",
        created_at: "",
        game: r,
      },
    ];
    return <GameInvitationsSection userId="me" refreshKey={0} />;
  },
  "the unpaid players": (r) => {
    db.tables.hosted_games = [r];
    db.tables.game_participants = [{ game_id: "g1", user_id: "p1" }];
    return <UnpaidPlayersPanel />;
  },
  "more dates": (r) => {
    db.tables.hosted_games = [
      { ...r, series_id: "s1" },
      { ...r, id: "g2", series_id: "s1" },
    ];
    return <SeriesSessionsStrip game={{ ...asGame(r), seriesId: "s1" } as Game} />;
  },
};

const tz = process.env.TZ;
beforeEach(() => {
  db.tables = {};
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ny(16, "12:00"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe.each(["America/New_York", "America/Los_Angeles", "Asia/Tokyo"])("seen in %s", (zone) => {
  beforeEach(() => {
    process.env.TZ = zone;
  });

  it.each(Object.keys(PLACES))(
    "an all-day game has its day and no clock time in %s",
    async (name) => {
      const { container } = show(PLACES[name]!(row(true)));
      await waitFor(() => expect(container.textContent).toMatch(/Sat, Dec 19 · All day/));
      expect(container.textContent).not.toMatch(CLOCK);
    },
  );
});

it.each(Object.keys(PLACES))("a timed game keeps its clock time in %s", async (name) => {
  process.env.TZ = "America/New_York";
  const { container } = show(PLACES[name]!(row(false)));
  await waitFor(() => expect(container.textContent).toMatch(/6:00\sPM/));
  expect(container.textContent).not.toMatch(/All day/);
});

describe("a guardian's cancel button", () => {
  const button = async (now: number, r: Row, underWay = false) => {
    vi.setSystemTime(now);
    const child = kid(r);
    db.tables.kids = [{ ...child, upcoming: [{ ...child.upcoming[0], underWay }] }];
    show(<ChildrenActivitySection />);
    await screen.findByText("Open run");
    return !!screen.queryByRole("button", { name: "Cancel spot" });
  };

  it("stays on an all-day game's day, until the host starts it", async () => {
    expect(await button(ny(19, "09:00"), row(true))).toBe(true);
    cleanup();
    expect(await button(ny(19, "09:00"), row(true), true)).toBe(false);
  });

  it("goes at a timed game's start, as before", async () => {
    expect(await button(ny(19, "17:59"), row(false))).toBe(true);
    cleanup();
    expect(await button(ny(19, "18:01"), row(false))).toBe(false);
  });
});

describe("an all-day game on its day", () => {
  const open = () => {
    vi.setSystemTime(ny(19, "09:00"));
    return row(true);
  };

  it("shows its price in the games list, not 'In progress'", () => {
    show(PLACES["the games list"]!(open()));
    expect(screen.getByText("$10")).toBeTruthy();
    expect(screen.queryByText("In progress")).toBeNull();
  });

  it("can still be answered for among the invitations, until its host starts it", async () => {
    show(PLACES["the invitations"]!(open()));
    expect(await screen.findByRole("button", { name: "Accept" })).toBeTruthy();
    cleanup();
    const { container } = show(PLACES["the invitations"]!({ ...open(), status: "in_progress" }));
    await new Promise((done) => setTimeout(done, 0));
    expect(container.textContent).toBe("");
  });

  it("can be joined from the gym's events", async () => {
    show(PLACES["a gym's events"]!(open()));
    expect(await screen.findByText("Join · $10")).toBeTruthy();
  });

  it("leaves a timed game that is being played as it was", async () => {
    vi.setSystemTime(ny(19, "18:30"));
    show(PLACES["the games list"]!(row(false)));
    expect(screen.getByText("In progress")).toBeTruthy();
    show(PLACES["a gym's events"]!(row(false)));
    expect(await screen.findByText("Happening now")).toBeTruthy();
  });
});

describe("Home's today row", () => {
  const today = async (now: number, ...games: Row[]) => {
    vi.setSystemTime(now);
    db.tables = { hosted_games: games, game_participants: [], join_requests: [] };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(() => useNeedsAction(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const detail = result.current.items.find((i) => i.id === "today")?.detail ?? null;
    unmount();
    return detail;
  };
  const TWO_DAYS = row(true, { duration: "2880 min" });
  const OLD_TIMES = row(true, { date: EVENING, duration: "60 min" });

  it.each<[string, number, Row, string | null]>([
    ["at 1 AM", ny(19, "01:00"), row(true), "Today · All day · hosting"],
    ["at 3 PM", ny(19, "15:00"), row(true), "Today · All day · hosting"],
    ["at 11 PM", ny(19, "23:00"), row(true), "Today · All day · hosting"],
    ["the morning after", ny(20, "00:30"), row(true), null],
    ["on the second day", ny(20, "15:00"), TWO_DAYS, "Today · All day · hosting"],
    ["after the second day", ny(21, "00:30"), TWO_DAYS, null],
    ["with its old evening times", ny(19, "23:00"), OLD_TIMES, "Today · All day · hosting"],
    ["cancelled", ny(19, "15:00"), row(true, { cancelled_at: ALL_DAY }), null],
  ])("%s", async (_n, now, game, detail) => {
    expect(await today(now, game)).toBe(detail);
  });

  it("keeps a timed game until two hours after its start", async () => {
    expect(await today(ny(19, "19:30"), row(false))).toMatch(/^6:00 PM/);
    expect(await today(ny(19, "20:30"), row(false))).toBeNull();
  });
});

describe("my availability calendar", () => {
  it("is blocked on every day of an all-day game, also one that has begun", async () => {
    vi.setSystemTime(ny(21, "09:00"));
    db.tables.hosted_games = [row(true, { duration: "4320 min" }), row(false, { id: "old" })];
    const blocks = await listMyBusyBlocks();
    expect(blocks.map((b) => [b.date, b.allDay])).toEqual([
      ["2026-12-19", true],
      ["2026-12-20", true],
      ["2026-12-21", true],
    ]);
  });
});

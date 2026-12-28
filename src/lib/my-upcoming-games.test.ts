import { describe, expect, it } from "vitest";
import { buildMyUpcoming, waitlistLine, waitlistOutsideUpcoming } from "./my-upcoming-games";
import type { Game } from "./sample-data";

const base: Game = {
  id: "g",
  sport: "Basketball",
  title: "Run",
  host: { name: "H", username: "@h", avatar: "H", rating: 5 },
  date: new Date("2026-09-01T18:00:00Z").toISOString(),
  duration: "90 min",
  location: "Park",
  neighborhood: "",
  distanceMi: 1,
  lat: 50,
  lng: 50,
  maxPlayers: 10,
  joined: 0,
  skill: "All Levels",
  price: 0,
  indoor: false,
  isPrivate: false,
  image: "",
  description: "",
  equipment: [],
};

const NOW = +new Date("2026-08-26T12:00:00Z");
const ME = "me";

type TestGame = Game & { hostUserId?: string };

function game(id: string, iso: string, more: Partial<TestGame> = {}): TestGame {
  return { ...base, id, date: iso, hostUserId: "someone-else", ...more };
}
const request = (game_id: string, status: "pending" | "approved" | "rejected") => ({
  id: `r-${game_id}-${status}`,
  game_id,
  status,
});
const waiting = (
  gameId: string,
  position: string,
  status: "waiting" | "approved" | "declined" = "waiting",
) => ({ id: `w-${gameId}-${position}`, gameId, position, status });

function build(over: Partial<Parameters<typeof buildMyUpcoming>[0]> = {}) {
  return buildMyUpcoming({
    pool: [],
    joinedIds: [],
    userId: ME,
    requests: [],
    waitlist: [],
    now: NOW,
    ...over,
  });
}
const states = (entries: ReturnType<typeof build>) => entries.map((e) => `${e.game.id}:${e.state}`);

describe("buildMyUpcoming", () => {
  it("lists hosted, joined, approved, requested and waitlisted games as one list by date", () => {
    const entries = build({
      pool: [
        game("wait", "2026-09-05T18:00:00Z"),
        game("host", "2026-09-04T18:00:00Z", { hostUserId: ME }),
        game("req", "2026-09-03T18:00:00Z"),
        game("in", "2026-09-02T18:00:00Z"),
        game("ok", "2026-09-01T18:00:00Z"),
        game("other", "2026-09-01T10:00:00Z"),
      ],
      joinedIds: ["in"],
      requests: [request("req", "pending"), request("ok", "approved")],
      waitlist: [waiting("wait", "Guard")],
    });
    expect(states(entries)).toEqual([
      "ok:approved",
      "in:joined",
      "req:requested",
      "host:hosting",
      "wait:waitlisted",
    ]);
  });

  it("carries the request for a requested or approved game, and the positions for a waitlisted one", () => {
    const pending = request("req", "pending");
    const guard = waiting("wait", "Guard");
    const wing = waiting("wait", "Wing", "approved");
    const [req, wait] = build({
      pool: [game("req", "2026-09-01T18:00:00Z"), game("wait", "2026-09-02T18:00:00Z")],
      requests: [pending],
      waitlist: [guard, wing],
    });
    expect(req.request).toBe(pending);
    expect(req.waitlist).toBeUndefined();
    expect(wait.waitlist).toEqual([guard, wing]);
    expect(wait.request).toBeUndefined();
  });

  it("shows each game once, in its strongest state", () => {
    const pool = [game("g", "2026-09-01T18:00:00Z")];
    // Hosting beats everything else.
    expect(
      states(
        build({
          pool: [game("g", "2026-09-01T18:00:00Z", { hostUserId: ME })],
          joinedIds: ["g"],
          requests: [request("g", "approved")],
          waitlist: [waiting("g", "Guard")],
        }),
      ),
    ).toEqual(["g:hosting"]);
    // A place on the roster beats the request that led to it and a waitlist row.
    expect(
      states(
        build({
          pool,
          joinedIds: ["g"],
          requests: [request("g", "approved")],
          waitlist: [waiting("g", "Guard")],
        }),
      ),
    ).toEqual(["g:joined"]);
    // An approved request beats a pending one for the same game, whatever the order they arrive in.
    expect(
      states(build({ pool, requests: [request("g", "pending"), request("g", "approved")] })),
    ).toEqual(["g:approved"]);
    // A request beats a waitlist row.
    expect(
      states(
        build({ pool, requests: [request("g", "pending")], waitlist: [waiting("g", "Guard")] }),
      ),
    ).toEqual(["g:requested"]);
  });

  it("never calls an approved request joined: the place comes later and can be refused", () => {
    const [entry] = build({
      pool: [game("g", "2026-09-01T18:00:00Z")],
      requests: [request("g", "approved")],
    });
    expect(entry.state).toBe("approved");
  });

  it("leaves out a declined request and a declined waitlist row", () => {
    expect(
      build({
        pool: [game("a", "2026-09-01T18:00:00Z"), game("b", "2026-09-02T18:00:00Z")],
        requests: [request("a", "rejected")],
        waitlist: [waiting("b", "Guard", "declined")],
      }),
    ).toEqual([]);
  });

  it("leaves out finished and cancelled games, and games the page does not know", () => {
    expect(
      states(
        build({
          pool: [
            game("done", "2026-08-20T18:00:00Z"),
            game("off", "2026-09-01T18:00:00Z", { status: "cancelled" } as Partial<TestGame>),
            game("live", "2026-09-02T18:00:00Z"),
          ],
          joinedIds: ["done", "off", "live", "unknown"],
          requests: [request("unknown-too", "pending")],
        }),
      ),
    ).toEqual(["live:joined"]);
  });

  it("lists a game once when the pool holds it twice", () => {
    const g = game("g", "2026-09-01T18:00:00Z");
    expect(states(build({ pool: [g, { ...g }], joinedIds: ["g"] }))).toEqual(["g:joined"]);
  });

  it("shows a multi-day series the member is in or hosts as its next session", () => {
    const entries = build({
      pool: [
        game("s1", "2026-08-20T18:00:00Z", { seriesId: "ser" }), // over
        game("s2", "2026-09-02T18:00:00Z", { seriesId: "ser" }),
        game("s3", "2026-09-04T18:00:00Z", { seriesId: "ser" }),
        game("s4", "2026-09-06T18:00:00Z", { seriesId: "ser" }),
      ],
      joinedIds: ["s1", "s2", "s3"],
      requests: [request("s4", "pending")],
    });
    expect(states(entries)).toEqual(["s2:joined", "s4:requested"]);
    // The count is of the member's own sessions, as on the rest of Me.
    expect(entries[0].game.seriesCount).toBe(3);
  });

  it("lists every session of a series the member asked to join or was approved for", () => {
    // Each session has its own request, its own answer from the host and its own next step. Folded into one card,
    // the second approval would not be on the list at all, and "Cancel request" would act on only the first.
    const series = [
      game("s2", "2026-09-02T18:00:00Z", { seriesId: "ser" }),
      game("s3", "2026-09-04T18:00:00Z", { seriesId: "ser" }),
      game("s4", "2026-09-06T18:00:00Z", { seriesId: "ser" }),
      game("s5", "2026-09-08T18:00:00Z", { seriesId: "ser" }),
    ];
    const entries = build({
      pool: series,
      requests: [
        request("s2", "approved"),
        request("s3", "approved"),
        request("s4", "pending"),
        request("s5", "pending"),
      ],
    });
    expect(states(entries)).toEqual(["s2:approved", "s3:approved", "s4:requested", "s5:requested"]);
    expect(entries.map((e) => e.request?.game_id)).toEqual(["s2", "s3", "s4", "s5"]);
    // No card stands for more than its own session.
    expect(entries.map((e) => e.game.seriesCount)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("lists every session of a series the member waits on, each with its own positions", () => {
    const rows = [waiting("s2", "Guard"), waiting("s3", "Wing", "approved")];
    const entries = build({
      pool: [
        game("s2", "2026-09-02T18:00:00Z", { seriesId: "ser" }),
        game("s3", "2026-09-04T18:00:00Z", { seriesId: "ser" }),
      ],
      waitlist: rows,
    });
    expect(states(entries)).toEqual(["s2:waitlisted", "s3:waitlisted"]);
    expect(entries.map((e) => e.waitlist?.map((w) => w.position))).toEqual([["Guard"], ["Wing"]]);
    // So neither row is left over for "My waitlist".
    expect(waitlistOutsideUpcoming(rows, entries)).toEqual([]);
  });

  it("keeps a joined series as one card beside a later session still asked for", () => {
    const entries = build({
      pool: [
        game("s2", "2026-09-02T18:00:00Z", { seriesId: "ser" }),
        game("s3", "2026-09-04T18:00:00Z", { seriesId: "ser" }),
        game("s4", "2026-09-06T18:00:00Z", { seriesId: "ser" }),
      ],
      joinedIds: ["s2", "s3"],
      requests: [request("s4", "pending")],
    });
    expect(states(entries)).toEqual(["s2:joined", "s4:requested"]);
    expect(entries[0].game.seriesCount).toBe(2);
  });

  it("puts the stronger state first when two games start at the same time", () => {
    const at = "2026-09-01T18:00:00Z";
    expect(
      states(
        build({
          pool: [game("wait", at), game("in", at), game("host", at, { hostUserId: ME })],
          joinedIds: ["in"],
          waitlist: [waiting("wait", "Guard")],
        }),
      ),
    ).toEqual(["host:hosting", "in:joined", "wait:waitlisted"]);
  });

  it("lists nothing as hosted for a signed-out viewer", () => {
    expect(
      build({
        pool: [game("g", "2026-09-01T18:00:00Z", { hostUserId: undefined })],
        userId: undefined,
      }),
    ).toEqual([]);
  });
});

describe("waitlistOutsideUpcoming", () => {
  it("keeps what the list does not show as waitlisted: declined, over, unknown, or already in", () => {
    const shown = waiting("wait", "Guard");
    const offered = waiting("wait", "Wing", "approved");
    const declined = waiting("wait", "Center", "declined");
    const joinedToo = waiting("in", "Guard");
    const over = waiting("done", "Guard");
    const unknown = waiting("unknown", "Guard");
    const waitlist = [shown, offered, declined, joinedToo, over, unknown];
    const entries = build({
      pool: [
        game("wait", "2026-09-01T18:00:00Z"),
        game("in", "2026-09-02T18:00:00Z"),
        game("done", "2026-08-20T18:00:00Z"),
      ],
      joinedIds: ["in"],
      waitlist,
    });
    expect(waitlistOutsideUpcoming(waitlist, entries)).toEqual([
      declined,
      joinedToo,
      over,
      unknown,
    ]);
  });

  it("keeps every row when nothing is listed", () => {
    const rows = [waiting("a", "Guard"), waiting("b", "Wing", "declined")];
    expect(waitlistOutsideUpcoming(rows, [])).toEqual(rows);
  });
});

describe("waitlistLine", () => {
  it("names each position and where it stands", () => {
    expect(waitlistLine([waiting("g", "Guard")])).toBe("Guard: waiting for the host");
    expect(waitlistLine([waiting("g", "Guard"), waiting("g", "Wing", "approved")])).toBe(
      "Guard: waiting for the host · Wing: spot offered. Open the game to claim it.",
    );
  });
});

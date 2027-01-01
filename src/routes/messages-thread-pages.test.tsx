// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * A thread longer than one answer of the server (1,000 rows): it used to be read oldest first with no limit, so the
 * newest messages were the ones missing. It now opens with the newest page, loads earlier ones on request, and re-reads
 * everything from the oldest loaded message on after a gap, so that nothing in between is ever missing. The page is
 * rendered over a database fake that answers as PostgREST does: filters, order, limit, and its own row limit.
 */
type Row = Record<string, unknown> & { id: string; created_at: string };
type Answer = { data: unknown; error: unknown };

const ME = "11111111-1111-4111-8111-111111111111";
const THEM = "22222222-2222-4222-8222-222222222222";

const db = vi.hoisted(() => ({
  messages: [] as Row[],
  reactions: [] as Row[],
  /** The reads of a table, as they were sent. */
  sent: [] as { table: string; filters: string[]; limit: number | null }[],
  /** Holds every read of this table until the test answers it. */
  hold: null as string | null,
  held: [] as Array<(failure?: string) => void>,
  /** The read of who has accepted the thread waits for this. */
  header: null as Promise<void> | null,
  /** The thread the page shows, what its link carries, and who it is with. */
  conversation: "c1",
  search: {} as { draft?: string },
  name: "Jordan",
  /** Who has accepted it: a thread I have not accepted is a message request. */
  accepted: [] as string[],
  /** How often the thread was marked read. */
  marked: 0,
  /** Decides whether a read fails. */
  fails: (_table: string, _filters: string[]): boolean => false,
  on: [] as { event: string; table: string; cb: (payload: unknown) => void }[],
  onStatus: null as null | ((status: string) => void),
}));

vi.mock("@/integrations/supabase/client", () => {
  const SERVER_ROW_LIMIT = 1000;
  type Test = (r: Row) => boolean;
  const compare = (column: string, op: string, value: string): Test => {
    if (op === "lt") return (r) => String(r[column]) < value;
    if (op === "gt") return (r) => String(r[column]) > value;
    if (op === "lte") return (r) => String(r[column]) <= value;
    return (r) => String(r[column]) >= value;
  };
  const from = (table: string) => {
    const tests: Test[] = [];
    const filters: string[] = [];
    const orders: { column: string; up: boolean }[] = [];
    let limit: number | null = null;
    let inserted: Row | null = null;
    let updating = false;
    const rows = () => {
      const all =
        table === "messages" ? db.messages : table === "message_reactions" ? db.reactions : [];
      return all
        .filter((r) => tests.every((t) => t(r)))
        .sort((a, b) => {
          for (const { column, up } of orders) {
            const [x, y] = [String(a[column]), String(b[column])];
            if (x !== y) return x < y === up ? -1 : 1;
          }
          return 0;
        })
        .slice(0, Math.min(limit ?? SERVER_ROW_LIMIT, SERVER_ROW_LIMIT));
    };
    const filter = (name: string, test: Test) => {
      filters.push(name);
      tests.push(test);
      return q;
    };
    const one = async (): Promise<Answer> => {
      if (inserted) return { data: inserted, error: null };
      if (table === "conversations") {
        await db.header;
        return { data: { accepted_by: db.accepted }, error: null };
      }
      return { data: { id: THEM, display_name: db.name }, error: null };
    };
    const q = {
      select: () => q,
      update: () => {
        updating = true;
        return q;
      },
      insert: (values: Row) => {
        inserted = {
          ...values,
          id: "ffffffff-0000-4000-8000-000000000001",
          created_at: "2026-12-01T00:00:00.000001+00:00",
          read_at: null,
        };
        db.messages = [...db.messages, inserted];
        return q;
      },
      eq: (c: string, v: unknown) => filter(`${c}=${v}`, (r) => r[c] === v),
      neq: (c: string, v: unknown) => filter(`${c}!=${v}`, (r) => r[c] !== v),
      is: (c: string, v: unknown) => filter(`${c} is ${v}`, (r) => (r[c] ?? null) === v),
      like: () => q,
      in: (c: string, v: string[]) =>
        filter(`${c} in ${v.length}`, (r) => v.includes(String(r[c]))),
      lte: (c: string, v: string) => filter(`${c}<=${v}`, compare(c, "lte", v)),
      gte: (c: string, v: string) => filter(`${c}>=${v}`, compare(c, "gte", v)),
      or: (expression: string) => {
        const any = expression.split(",").map((part) => {
          const [, column, op, value] = /^(\w+)\.(lt|gt)\."?([^"]*)"?$/.exec(part)!;
          return compare(column!, op!, value!);
        });
        return filter(expression, (r) => any.some((t) => t(r)));
      },
      order: (column: string, { ascending = true } = {}) => {
        orders.push({ column, up: ascending });
        return q;
      },
      limit: (n: number) => {
        limit = n;
        return q;
      },
      maybeSingle: one,
      single: one,
      then: (answered: (a: Answer) => unknown, failed?: (e: unknown) => unknown) => {
        if (updating) {
          if (table === "messages") db.marked += 1;
          return Promise.resolve({ data: null, error: null }).then(answered, failed);
        }
        if (table === "conversation_participants") {
          const data = [{ user_id: ME }, { user_id: THEM }];
          return Promise.resolve({ data, error: null }).then(answered, failed);
        }
        db.sent.push({ table, filters, limit });
        const answer = (failure?: string): Answer =>
          failure || db.fails(table, filters)
            ? { data: null, error: { message: failure ?? "timeout" } }
            : { data: rows(), error: null };
        const held = db.hold === table;
        return new Promise<Answer>((resolve) => {
          if (held) db.held.push((failure) => resolve(answer(failure)));
          else resolve(answer());
        }).then(answered, failed);
      },
    };
    return q;
  };
  const channel = {
    on: (_type: string, f: { event: string; table: string }, cb: (payload: unknown) => void) => {
      db.on.push({ event: f.event, table: f.table, cb });
      return channel;
    },
    subscribe: (cb: (status: string) => void) => {
      db.onStatus = cb;
      return channel;
    },
    track: async () => "ok",
    presenceState: () => ({}),
  };
  return {
    supabase: {
      from,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: { getUser: async () => ({ data: { user: { id: ME } }, error: null }) },
    },
  };
});
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => ME }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ conversationId: db.conversation }),
    useSearch: () => db.search,
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
const auth = { user: { id: ME } };
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: auth.user, loading: false }) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ can: () => ({ allowed: true, reason: null }) }),
}));
vi.mock("@/lib/moderation", () => ({ useBlock: () => ({ blocked: false }) }));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("@/lib/message-attachments.functions", () => ({ finalizeMessageAttachment: vi.fn() }));
vi.mock("@/components/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/messages/ThreadSafetyDialog", () => ({ ThreadSafetyDialog: () => null }));
vi.mock("@/components/MessageAttachment", () => ({ MessageAttachment: () => null }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null, UserAvatarById: () => null }));
vi.mock("@/lib/user-avatars", () => ({ usePrefetchUserAvatars: () => undefined }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }));

// Threads of over a thousand rendered messages.
vi.setConfig({ testTimeout: 30_000 });

const { toast } = await import("sonner");
const { READ_RETRY_FIRST_MS, READ_RETRY_MAX_MS } = await import("@/lib/read-retry");
const { Route } = await import("@/routes/messages.$conversationId");
const { component: Page, remountDeps } = (
  Route as unknown as {
    options: {
      component: () => ReactNode;
      remountDeps: (opts: { params: { conversationId: string } }) => unknown;
    };
  }
).options;
/** The page as the router shows it: a new one whenever the route's own `remountDeps` answer differently. */
const Thread = () => (
  <Page key={JSON.stringify(remountDeps({ params: { conversationId: db.conversation } }))} />
);

const idOf = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const timeOf = (n: number) =>
  new Date(Date.UTC(2026, 9, 1) + n * 1000).toISOString().replace("Z", "000+00:00");
const msg = (n: number, over: Partial<Row> = {}): Row => ({
  id: idOf(n),
  conversation_id: "c1",
  sender_id: THEM,
  body: `m${n}`,
  read_at: null,
  created_at: timeOf(n),
  reply_to_id: null,
  deleted_at: null,
  ...over,
});
/** Messages 1 to `count`; the thread of a test is always these unless it says otherwise. */
const thread = (count: number) => Array.from({ length: count }, (_, i) => msg(i + 1));
const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => `m${from + i}`);

let container: HTMLElement;
/** The messages on screen, top to bottom. */
const shown = () =>
  [...container.querySelectorAll(".rounded-2xl.leading-relaxed")].map((el) => el.textContent);
// By text: a query by role goes through every button of every message.
const earlierButton = () => screen.queryByText("Earlier messages");
/** Lets the reads that answer at once answer, one after the other, and React show them. */
const settle = async () => {
  for (let i = 0; i < 4; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};
const answerNext = async (failure?: string) => {
  await act(async () => db.held.shift()!(failure));
  await settle();
};
const event = (type: "INSERT" | "UPDATE", row: Row, table = "messages") =>
  act(() => db.on.find((h) => h.event === type && h.table === table)!.cb({ new: row, old: null }));
const reads = (table = "messages") => db.sent.filter((r) => r.table === table);

async function open() {
  ({ container } = render(<Thread />));
  await settle();
}
/** Opens the page; the answer takes the same page on to another thread, as a tap on a message alert does. */
async function openToGoOn() {
  const page = render(<Thread />);
  ({ container } = page);
  await settle();
  return async (conversation: string, name: string, messages: Row[], search = {}) => {
    Object.assign(db, { conversation, name, messages, search });
    page.rerender(<Thread />);
    await settle();
  };
}
/** The channel is live (again): the thread catches up. */
async function live() {
  await act(async () => db.onStatus!("SUBSCRIBED"));
  await settle();
}
async function loadEarlier() {
  fireEvent.click(earlierButton()!);
  await settle();
}

beforeEach(() => {
  Object.assign(db, { messages: [], reactions: [], sent: [], hold: null, held: [], on: [] });
  Object.assign(db, { conversation: "c1", name: "Jordan", accepted: [ME, THEM], marked: 0 });
  db.search = {};
  auth.user = { id: ME };
  db.header = null;
  db.fails = () => false;
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("a thread opens with its newest messages", () => {
  it.each([
    [0, 0],
    [199, 0],
    [200, 0],
    [201, 1],
    [1200, 5],
  ])("of %i messages, the newest first, and all in %i more taps", async (count, taps) => {
    db.messages = thread(count);
    await open();
    expect(shown()).toEqual(range(Math.max(1, count - 199), count));
    expect(reads()).toHaveLength(1);
    for (let i = 0; i < taps; i++) await loadEarlier();
    expect(shown()).toEqual(range(1, count));
    expect(earlierButton()).toBeNull();
    expect(reads()).toHaveLength(1 + taps);
  });

  it("neither skips nor repeats messages sent at the same moment at the edge of a page", async () => {
    // Messages 190 to 215 of 400 were sent at once; the first page ends at 201.
    db.messages = thread(400).map((m, i) =>
      i >= 189 && i <= 214 ? { ...m, created_at: timeOf(190) } : m,
    );
    await open();
    expect(shown()).toEqual(range(201, 400));
    await loadEarlier();
    expect(shown()).toEqual(range(1, 400));
  });
});

describe("loading earlier messages", () => {
  it("says it is loading, and says so when it fails, with nothing lost and a way to try again", async () => {
    db.messages = thread(300);
    await open();
    db.hold = "messages";
    fireEvent.click(earlierButton()!);
    await settle();
    const loading = screen.getByText("Loading…") as HTMLButtonElement;
    expect(loading.disabled).toBe(true);
    await answerNext("offline");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't load earlier messages.");
    expect(shown()).toEqual(range(101, 300));
    db.hold = null;
    fireEvent.click(screen.getByText("Try again"));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(shown()).toEqual(range(1, 300));
  });

  it("keeps the message the reader was at where it was", async () => {
    db.messages = [...thread(299), msg(300, { sender_id: ME })];
    await open();
    const scroller = container.querySelector<HTMLElement>(".overflow-y-auto")!;
    // Every row is 50 px high; the row's place follows from the rows above it and how far the list is scrolled.
    let top = 40;
    Object.defineProperty(scroller, "scrollTop", { get: () => top, set: (v: number) => (top = v) });
    Object.defineProperty(scroller, "scrollHeight", { get: () => scroller.children.length * 50 });
    Object.defineProperty(scroller, "clientHeight", { get: () => 600 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return { top: [...scroller.children].indexOf(this) * 50 - top } as DOMRect;
    });
    fireEvent.scroll(scroller);
    const row = [...scroller.children].find((el) => el.textContent!.includes("m150"))!;
    const place = () => row.getBoundingClientRect().top;
    const before = place();
    await loadEarlier();
    expect(shown()).toEqual(range(1, 300));
    expect(place()).toBe(before);
  });

  it("keeps a message sent, edited or unsent while the page loads", async () => {
    db.messages = thread(300);
    await open();
    db.hold = "messages";
    fireEvent.click(earlierButton()!);
    await settle();
    // The page is answered from before these: the events are newer than its copy of the rows.
    event("INSERT", msg(301));
    event("UPDATE", msg(50, { body: "m50 edited" }));
    event("UPDATE", msg(60, { body: null, deleted_at: timeOf(400) }));
    event("UPDATE", msg(150, { body: null, deleted_at: timeOf(400) }));
    await answerNext();
    const expected = range(1, 301);
    expected[49] = "m50 edited";
    expected[59] = "Message unsent";
    expected[149] = "Message unsent";
    expect(shown()).toEqual(expected);
  });

  it("shows the sender's own message at the end, however much is loaded", async () => {
    db.messages = thread(300);
    await open();
    fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: "on my way" } });
    await act(async () => fireEvent.click(screen.getByLabelText("Send")));
    await settle();
    await loadEarlier();
    expect(shown()).toEqual([...range(1, 300), "on my way"]);
  });
});

describe("catching up", () => {
  it("leaves no hole after a gap of more than one page, and picks up edits and unsent messages", async () => {
    db.messages = thread(300);
    await open();
    await live();
    // While the phone slept: 2,000 more, one edited and one unsent among those on screen, and some sent at the same
    // moment around the end of the catch-up's first page (1100).
    db.messages = thread(2300).map((m, i) => {
      if (i === 149) return { ...m, body: "m150 edited" };
      if (i === 199) return { ...m, deleted_at: timeOf(1) };
      return i >= 1094 && i <= 1104 ? { ...m, created_at: timeOf(1095) } : m;
    });
    db.sent = [];
    await live();
    const expected = range(101, 2300);
    expected[49] = "m150 edited";
    expected[99] = "Message unsent";
    expect(shown()).toEqual(expected);
    expect(reads().map((r) => r.limit)).toEqual([1000, 1000, 1000]);
    await loadEarlier();
    expect(shown().slice(0, 100)).toEqual(range(1, 100));
  });

  it("shows none of a catch-up that fails part way, and fills the gap with the next one", async () => {
    db.messages = thread(300);
    await open();
    db.messages = thread(1500);
    db.fails = (table, filters) => table === "messages" && filters.some((f) => f.includes(".gt."));
    await live();
    expect(shown()).toEqual(range(101, 300));
    db.fails = () => false;
    await live();
    expect(shown()).toEqual(range(101, 1500));
  });

  it("closes the gap when the load on mount and the first catch-up are answered far apart", async () => {
    db.messages = thread(300);
    db.hold = "messages";
    await open();
    await live();
    expect(db.held).toHaveLength(2);
    await answerNext();
    db.messages = thread(700);
    await answerNext();
    // The second newest page (501 to 700) does not reach the first (101 to 300): read on from the first.
    await answerNext();
    expect(shown()).toEqual(range(101, 700));
    expect(earlierButton()).toBeTruthy();
  });

  it("does the same when they are answered the other way round", async () => {
    db.messages = thread(700);
    db.hold = "messages";
    await open();
    await live();
    const [mount, catchUp] = db.held.splice(0);
    await act(async () => catchUp!());
    await settle();
    db.messages = thread(300);
    await act(async () => mount!());
    await settle();
    expect(shown()).toEqual(range(501, 700));
    db.hold = null;
    db.messages = thread(700);
    await loadEarlier();
    expect(shown()).toEqual(range(301, 700));
  });

  it("leaves no hole in a chat that was empty when opened", async () => {
    await open();
    await live();
    for (let n = 1; n <= 5; n++) event("INSERT", msg(n));
    expect(shown()).toEqual(range(1, 5));
    db.messages = thread(400);
    db.hold = "messages";
    await live();
    // One more arrives while the page is out. It is newer than the page, so it stays.
    event("INSERT", msg(401));
    db.hold = null;
    await answerNext();
    expect(shown()).toEqual(range(201, 401));
    await loadEarlier();
    expect(shown()).toEqual(range(1, 401));
    expect(earlierButton()).toBeNull();
  });

  it("asks again with the next message after a catch-up that failed, and marks nothing read before", async () => {
    db.messages = thread(20);
    await open();
    await live();
    // While the phone slept: five more, and the catch-up cannot read them.
    db.messages = thread(25);
    db.fails = (table) => table === "messages";
    await live();
    expect(shown()).toEqual(range(1, 20));
    const marked = db.marked;
    db.messages = thread(26);
    event("INSERT", msg(26));
    await settle();
    expect(shown()).toEqual([...range(1, 20), "m26"]);
    expect(db.marked).toBe(marked);
    db.fails = () => false;
    db.messages = thread(27);
    event("INSERT", msg(27));
    await settle();
    expect(shown()).toEqual(range(1, 27));
    expect(db.marked).toBe(marked + 1);
    // Nothing is missing now: the next message is marked read as it arrives, with no read of the thread.
    db.sent = [];
    event("INSERT", msg(28));
    await settle();
    expect(shown()).toEqual(range(1, 28));
    expect(reads()).toHaveLength(0);
    expect(db.marked).toBe(marked + 2);
  });

  it("marks nothing read for a message that arrives while a catch-up is out, until its read is in", async () => {
    db.messages = thread(20);
    await open();
    await live();
    const marked = db.marked;
    // After a drop: five more were sent, and the catch-up's read is slow.
    db.messages = thread(26);
    db.hold = "messages";
    await live();
    event("INSERT", msg(26));
    await settle();
    expect(shown()).toEqual([...range(1, 20), "m26"]);
    expect(db.held).toHaveLength(1);
    expect(db.marked).toBe(marked);
    await answerNext();
    expect(shown()).toEqual(range(1, 26));
    expect(db.marked).toBe(marked + 1);
  });

  it("marks the thread read as its messages go on screen, without waiting for who has agreed to it", async () => {
    db.messages = thread(20);
    await open();
    await live();
    const marked = db.marked;
    // After a drop: three more were sent. Their read answers at once; the read of who has agreed never does.
    db.messages = thread(23);
    db.header = new Promise(() => {});
    await live();
    expect(shown()).toEqual(range(1, 23));
    expect(db.marked).toBe(marked + 1);
    // And the next message is marked as it arrives: nothing is missing.
    event("INSERT", msg(24));
    await settle();
    expect(db.marked).toBe(marked + 2);
  });

  it("marks nothing read for a second message that arrives while the read after a failure is out", async () => {
    db.messages = thread(20);
    await open();
    await live();
    db.messages = thread(25);
    db.fails = (table) => table === "messages";
    await live();
    db.fails = () => false;
    const marked = db.marked;
    db.messages = thread(27);
    db.hold = "messages";
    event("INSERT", msg(26));
    await settle();
    event("INSERT", msg(27));
    await settle();
    // One read for both, and it is still out.
    expect(db.held).toHaveLength(1);
    expect(shown()).toEqual([...range(1, 20), "m26", "m27"]);
    expect(db.marked).toBe(marked);
    await answerNext("timeout");
    expect(shown()).toEqual([...range(1, 20), "m26", "m27"]);
    expect(db.marked).toBe(marked);
    // The next read answers: everything is on screen, and only now is the thread marked read.
    db.messages = thread(28);
    event("INSERT", msg(28));
    await settle();
    expect(db.marked).toBe(marked);
    await answerNext();
    expect(shown()).toEqual(range(1, 28));
    expect(db.marked).toBe(marked + 1);
  });

  it("marks nothing read when an older catch-up answers after a newer one failed", async () => {
    db.messages = thread(20);
    await open();
    await live();
    const marked = db.marked;
    db.hold = "messages";
    await live();
    await live();
    const [older, newer] = db.held.splice(0);
    await act(async () => newer!("timeout"));
    await settle();
    // The older one is answered from before five more were sent.
    await act(async () => older!());
    await settle();
    db.messages = thread(25);
    expect(shown()).toEqual(range(1, 20));
    expect(db.marked).toBe(marked);
    db.hold = null;
    db.messages = thread(26);
    event("INSERT", msg(26));
    await settle();
    expect(shown()).toEqual(range(1, 26));
    expect(db.marked).toBe(marked + 1);
  });

  it("still marks the thread read when an older catch-up never answers", async () => {
    db.messages = thread(20);
    await open();
    await live();
    const marked = db.marked;
    db.hold = "messages";
    await live();
    // A request that is lost has no answer. The next catch-up reads everything it would have.
    db.messages = thread(25);
    await live();
    const [, newer] = db.held.splice(0);
    await act(async () => newer!());
    await settle();
    expect(shown()).toEqual(range(1, 25));
    expect(db.marked).toBe(marked + 1);
    event("INSERT", msg(26));
    await settle();
    expect(db.marked).toBe(marked + 2);
  });

  it("marks the thread read with the next message when an older catch-up answers after the newer one", async () => {
    db.messages = thread(20);
    await open();
    await live();
    db.hold = "messages";
    await live();
    await live();
    const [older, newer] = db.held.splice(0);
    await act(async () => newer!());
    await settle();
    await act(async () => older!());
    await settle();
    const marked = db.marked;
    // Both are in: the older answer must not count as a catch-up still to come.
    db.hold = null;
    db.messages = thread(21);
    event("INSERT", msg(21));
    await settle();
    expect(shown()).toEqual(range(1, 21));
    expect(db.marked).toBe(marked + 1);
  });

  it("asks again by itself after a catch-up that failed, after a pause that grows, and not in a hidden tab", async () => {
    db.messages = thread(20);
    await open();
    await live();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    /** Lets this much time pass, and the reads sent in it answer. */
    const pass = async (ms: number) => {
      for (const step of [ms, 0, 0, 0, 0])
        await act(async () => void (await vi.advanceTimersByTimeAsync(step)));
    };
    const rejoin = async () => {
      await act(async () => db.onStatus!("SUBSCRIBED"));
      await pass(0);
    };
    // While the phone slept: five more, and no read of them answers.
    db.messages = thread(25);
    db.fails = (table) => table === "messages";
    await rejoin();
    const marked = db.marked;
    db.sent = [];
    let sent = 0;
    for (const pause of [
      READ_RETRY_FIRST_MS,
      2 * READ_RETRY_FIRST_MS,
      4 * READ_RETRY_FIRST_MS,
      READ_RETRY_MAX_MS,
      READ_RETRY_MAX_MS,
    ]) {
      await pass(pause - 1);
      expect(reads()).toHaveLength(sent);
      await pass(1);
      expect(reads()).toHaveLength(++sent);
    }
    expect(shown()).toEqual(range(1, 20));
    expect(db.marked).toBe(marked);
    // None of these says so: the member asked for none of them. Only the load as the chat opens and Try again do.
    expect(toast.error).not.toHaveBeenCalled();
    // The next one fails in a hidden tab: nothing more is sent until the member is back.
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await pass(READ_RETRY_MAX_MS);
    expect(reads()).toHaveLength(++sent);
    await pass(10 * READ_RETRY_MAX_MS);
    expect(reads()).toHaveLength(sent);
    db.fails = () => false;
    visibility.mockReturnValue("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await pass(0);
    expect(reads()).toHaveLength(++sent);
    expect(shown()).toEqual(range(1, 25));
    expect(db.marked).toBe(marked + 1);
    // It answered, so nothing asks again, and after the next failure the pause is the first one again.
    await pass(10 * READ_RETRY_MAX_MS);
    expect(reads()).toHaveLength(sent);
    db.fails = (table) => table === "messages";
    await rejoin();
    expect(reads()).toHaveLength(++sent);
    await pass(READ_RETRY_FIRST_MS - 1);
    expect(reads()).toHaveLength(sent);
    await pass(1);
    expect(reads()).toHaveLength(++sent);
    // A catch-up that starts before the pause is over takes its place.
    db.fails = () => false;
    await rejoin();
    expect(reads()).toHaveLength(++sent);
    await pass(10 * READ_RETRY_MAX_MS);
    expect(reads()).toHaveLength(sent);
    // Leaving the chat ends it: after two catch-ups that failed one after the other, and for one that fails later.
    db.hold = "messages";
    for (let i = 0; i < 3; i++) await rejoin();
    const stillOut = db.held.pop()!;
    await act(async () => db.held.splice(0).forEach((answer) => answer("timeout")));
    await pass(0);
    expect(reads()).toHaveLength((sent += 3));
    cleanup();
    await act(async () => stillOut("timeout"));
    await pass(10 * READ_RETRY_MAX_MS);
    expect(reads()).toHaveLength(sent);
  });

  it("leaves no hole in a chat whose first loads failed", async () => {
    db.messages = thread(300);
    db.fails = (table) => table === "messages";
    await open();
    await live();
    event("INSERT", msg(301));
    expect(shown()).toEqual(["m301"]);
    db.fails = () => false;
    db.messages = thread(700);
    await live();
    expect(shown()).toEqual(range(501, 700));
    await loadEarlier();
    await loadEarlier();
    expect(shown()).toEqual(range(101, 700));
  });

  it("keeps what is on screen when the first page is the whole chat, or older than it", async () => {
    await open();
    event("INSERT", msg(1));
    db.messages = thread(150);
    db.hold = "messages";
    await live();
    event("INSERT", msg(151));
    await answerNext();
    expect(shown()).toEqual(range(1, 151));
    expect(earlierButton()).toBeNull();
  });
});

describe("going on to another thread in the same page", () => {
  it("keeps an answer for the thread just left out of the next one", async () => {
    db.messages = thread(300);
    db.hold = "messages";
    const goOn = await openToGoOn();
    const left = db.held.splice(0);
    await goOn("c2", "Alex", [...thread(300), msg(900, { conversation_id: "c2" })]);
    await act(async () => left.forEach((answer) => answer()));
    await settle();
    expect(shown()).toEqual([]);
    while (db.held.length) await answerNext();
    expect(shown()).toEqual(["m900"]);
    expect(earlierButton()).toBeNull();
  });

  it("does not show its messages under the name of the one just left, nor as a request", async () => {
    db.messages = thread(3);
    db.accepted = [THEM];
    const goOn = await openToGoOn();
    expect(screen.getByText("Jordan")).toBeTruthy();
    expect(screen.getByText("Message request")).toBeTruthy();
    let answerHeader!: () => void;
    db.header = new Promise((resolve) => (answerHeader = resolve));
    db.accepted = [ME, THEM];
    await goOn("c2", "Alex", [msg(9, { conversation_id: "c2" })]);
    expect(shown()).toEqual(["m9"]);
    expect(screen.queryByText("Jordan")).toBeNull();
    expect(screen.queryByText("Message request")).toBeNull();
    await act(async () => answerHeader());
    await settle();
    expect(screen.getByText("Alex")).toBeTruthy();
    expect(screen.queryByText("Message request")).toBeNull();
  });
});

describe("what was open or typed in one thread", () => {
  const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
  const replying = () => screen.queryByText(/^Replying to/)?.textContent;

  it("stays there: the next thread starts with no reply in progress and an empty box", async () => {
    db.messages = thread(3);
    const goOn = await openToGoOn();
    fireEvent.click(screen.getAllByLabelText("Reply")[0]!);
    fireEvent.change(box(), { target: { value: "for Jordan" } });
    expect(replying()).toBe("Replying to Jordan");
    await goOn("c2", "Alex", [...thread(3), msg(9, { conversation_id: "c2" })]);
    expect(replying()).toBeUndefined();
    expect(box().value).toBe("");
    fireEvent.change(box(), { target: { value: "for Alex" } });
    await act(async () => fireEvent.click(screen.getByLabelText("Send")));
    await settle();
    expect(db.messages.find((m) => m.body === "for Alex")).toMatchObject({
      conversation_id: "c2",
      reply_to_id: null,
    });
  });

  it("gives way to the text the link to the next thread carries, which stays once the link has dropped it", async () => {
    db.messages = thread(3);
    const goOn = await openToGoOn();
    fireEvent.change(box(), { target: { value: "for Jordan" } });
    await goOn("c2", "Alex", [], { draft: "Are you still in for Friday?" });
    expect(box().value).toBe("Are you still in for Friday?");
    await goOn("c2", "Alex", []);
    expect(box().value).toBe("Are you still in for Friday?");
  });
});

describe("another account in the same thread", () => {
  // The page stays as it is then. Only what was loaded for the first account goes.
  it("is shown neither the messages nor the name loaded for the one before", async () => {
    db.messages = thread(3);
    db.accepted = [THEM];
    const goOn = await openToGoOn();
    expect(screen.getByText("Jordan")).toBeTruthy();
    expect(screen.getByText("Message request")).toBeTruthy();
    // Another account signs in, in another tab. Who this thread is with has not answered yet.
    let answerHeader!: () => void;
    db.header = new Promise((resolve) => (answerHeader = resolve));
    db.hold = "messages";
    auth.user = { id: THEM };
    await goOn("c1", "Sam", []);
    expect(shown()).toEqual([]);
    expect(screen.queryByText("Jordan")).toBeNull();
    expect(screen.queryByText("Message request")).toBeNull();
    await act(async () => answerHeader());
    while (db.held.length) await answerNext();
    expect(screen.getByText("Sam")).toBeTruthy();
  });
});

describe("while who the other person is still loads", () => {
  it("shows the messages, and keeps an unsent one unsent when that answers", async () => {
    let answerHeader!: () => void;
    db.header = new Promise((resolve) => (answerHeader = resolve));
    db.messages = thread(3);
    db.reactions = [{ id: "r1", created_at: "", message_id: idOf(1), user_id: THEM, emoji: "🔥" }];
    await open();
    expect(shown()).toEqual(range(1, 3));
    event("UPDATE", msg(2, { body: null, deleted_at: timeOf(9) }));
    await act(async () => answerHeader());
    await settle();
    expect(shown()).toEqual(["m1", "Message unsent", "m3"]);
    // The rest of the load goes on as before.
    expect(screen.getByText("Jordan")).toBeTruthy();
    expect(reads("message_reactions")).toHaveLength(1);
  });

  it("sends nothing until it is known whether this is a request", async () => {
    let answerHeader!: () => void;
    db.header = new Promise((resolve) => (answerHeader = resolve));
    db.messages = thread(3);
    db.accepted = [THEM];
    await open();
    expect(shown()).toEqual(range(1, 3));
    fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: "sure" } });
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    await settle();
    expect(db.messages).toHaveLength(3);
    await act(async () => answerHeader());
    await settle();
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Accept to reply").disabled).toBe(true);
  });

  it("shows the messages also when that fails, and says so", async () => {
    db.header = Promise.reject(new Error("offline"));
    db.messages = thread(3);
    await open();
    expect(shown()).toEqual(range(1, 3));
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});

describe("a message request in a long thread", () => {
  it("stays one, with a locked box, through earlier messages and a catch-up", async () => {
    db.messages = thread(300);
    db.accepted = [THEM];
    await open();
    const expectARequest = () => {
      expect(screen.getByText("Message request")).toBeTruthy();
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Accept to reply").disabled).toBe(
        true,
      );
    };
    expectARequest();
    await loadEarlier();
    expect(shown()).toEqual(range(1, 300));
    expectARequest();
    db.messages = thread(310);
    await live();
    expect(shown()).toEqual(range(1, 310));
    expectARequest();
  });
});

describe("a chat that could not be read as it opened", () => {
  it("says so once, is read again by itself, and is marked read only then", async () => {
    db.messages = thread(3);
    db.fails = (table) => table === "messages";
    await open();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    expect(db.marked).toBe(0);
    db.fails = () => false;
    await act(async () => void (await new Promise((r) => setTimeout(r, READ_RETRY_FIRST_MS))));
    await settle();
    expect(shown()).toEqual(range(1, 3));
    expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(db.marked).toBe(1);
  });
});

describe("a reply to a message further back than what is loaded", () => {
  it("still says what it answers, and stops saying it once that is unsent", async () => {
    db.messages = [...thread(299), msg(300, { reply_to_id: idOf(5) })];
    await open();
    const quote = () => container.querySelector(".truncate.opacity-80")?.textContent;
    expect(quote()).toBe("m5");
    event("UPDATE", msg(5, { body: null, deleted_at: timeOf(400) }));
    expect(quote()).toBe("Unsent message");
  });

  it("is read again after a gap", async () => {
    db.messages = [...thread(299), msg(300, { reply_to_id: idOf(5) })];
    await open();
    db.messages = db.messages.map((m) => (m.id === idOf(5) ? { ...m, deleted_at: timeOf(1) } : m));
    await live();
    expect(container.querySelector(".truncate.opacity-80")?.textContent).toBe("Unsent message");
  });

  it.each([
    ["the thread's next change", () => event("INSERT", msg(301))],
    ["a catch-up", live],
  ])("is asked for once, and after a failure again with %s", async (_when, next) => {
    db.messages = [...thread(299), msg(300, { reply_to_id: idOf(5) })];
    db.fails = (_table, filters) => filters.includes("id in 1");
    const quotes = () => reads().filter((r) => r.filters.includes("id in 1"));
    await open();
    await settle();
    expect(quotes()).toHaveLength(1);
    expect(container.querySelector(".truncate.opacity-80")).toBeNull();
    db.fails = () => false;
    await next();
    await settle();
    expect(container.querySelector(".truncate.opacity-80")?.textContent).toBe("m5");
    event("INSERT", msg(302));
    await settle();
    expect(quotes()).toHaveLength(2);
  });

  it("is still read again after a gap when an earlier catch-up could not read it", async () => {
    db.messages = [...thread(299), msg(300, { reply_to_id: idOf(5) })];
    await open();
    db.messages = db.messages.map((m) => (m.id === idOf(5) ? { ...m, deleted_at: timeOf(1) } : m));
    db.fails = (_table, filters) => filters.includes("id in 1");
    await live();
    expect(container.querySelector(".truncate.opacity-80")?.textContent).toBe("m5");
    db.fails = () => false;
    await live();
    expect(container.querySelector(".truncate.opacity-80")?.textContent).toBe("Unsent message");
  });
});

describe("reactions", () => {
  const like = (n: number): Row => ({
    id: `r${n}`,
    created_at: "",
    message_id: idOf(n),
    user_id: THEM,
    emoji: "🔥",
  });
  const counted = () => container.querySelectorAll("span.tabular-nums").length;

  it("asks for those of 250 messages in three requests, and a failed one wipes nothing", async () => {
    db.messages = thread(250);
    db.reactions = thread(250).map((_, i) => like(i + 1));
    await open();
    await loadEarlier();
    expect(counted()).toBe(250);
    db.sent = [];
    db.fails = (table, filters) =>
      table === "message_reactions" && filters[0] === "message_id in 50";
    await live();
    expect(reads("message_reactions").map((r) => r.filters[0])).toEqual([
      "message_id in 100",
      "message_id in 100",
      "message_id in 50",
    ]);
    expect(counted()).toBe(250);
  });

  it("lets an older answer replace nothing, and still uses it for what the newer one did not ask about", async () => {
    db.messages = thread(250);
    db.reactions = [like(10), like(200)];
    await open();
    expect(counted()).toBe(1);
    db.hold = "message_reactions";
    await loadEarlier();
    // The reactions of messages 1 to 50 are still out when a catch-up asks for all 250.
    await live();
    expect(db.held).toHaveLength(4);
    const [older, ...newer] = db.held.splice(0);
    db.reactions = [];
    await act(async () => newer.forEach((answer) => answer()));
    expect(counted()).toBe(0);
    db.reactions = [like(10)];
    await act(async () => older!());
    await settle();
    expect(counted()).toBe(0);
  });
});

import { beforeEach, expect, it, vi } from "vitest";

/**
 * The inbox while list_conversation_summaries fails: the fallback read every message of every thread, which the server
 * cuts at 1,000 rows, so one long busy thread left the others without a preview. Its two reads are now bounded.
 */
const ME = "me";
const THEM = "them";

const h = vi.hoisted(() => ({
  reads: [] as { table: string; calls: [string, ...unknown[]][] }[],
}));

vi.mock("@/integrations/supabase/client", () => {
  const answer = (table: string, calls: [string, ...unknown[]][]) => {
    if (table === "conversation_participants") {
      return calls.some(([name]) => name === "eq")
        ? [{ conversation_id: "long" }, { conversation_id: "quiet" }, { conversation_id: "empty" }]
        : ["long", "quiet", "empty"].map((id) => ({ conversation_id: id, user_id: THEM }));
    }
    if (table === "messages") return [{ conversation_id: "long" }, { conversation_id: "long" }];
    if (table !== "conversations") return [];
    return calls.some(
      ([name, columns]) => name === "select" && String(columns).includes("messages("),
    )
      ? [
          {
            id: "long",
            messages: [{ body: "newest here", created_at: "2026-12-02", sender_id: THEM }],
          },
          { id: "quiet", messages: [{ body: "see you", created_at: "2026-01-01", sender_id: ME }] },
          { id: "empty", messages: [] },
        ]
      : ["long", "quiet", "empty"].map((id) => ({ id, accepted_by: [ME] }));
  };
  const from = (table: string) => {
    const calls: [string, ...unknown[]][] = [];
    h.reads.push({ table, calls });
    const q: object = new Proxy(
      {},
      {
        get: (_target, name: string) =>
          name === "then"
            ? (done: (a: unknown) => unknown) =>
                Promise.resolve({ data: answer(table, calls), error: null }).then(done)
            : (...args: unknown[]) => {
                calls.push([name, ...args]);
                return q;
              },
      },
    );
    return q;
  };
  return {
    supabase: {
      from,
      rpc: async () => ({ data: null, error: { message: "timeout" } }),
      auth: { getUser: async () => ({ data: { user: { id: ME } } }) },
    },
  };
});

const { listMyConversations } = await import("./messages");

beforeEach(() => {
  h.reads = [];
});

it("shows each thread's newest message and its unread count, from two bounded reads", async () => {
  const list = await listMyConversations();
  expect(list.map((c) => [c.id, c.last_message, c.unread])).toEqual([
    ["long", "newest here", 2],
    ["quiet", "see you", 0],
    // Not "empty": a chat nobody has written in is left out, also when the summary call fails.
  ]);
  const newest = h.reads.find((r) =>
    r.calls.some(([name, columns]) => name === "select" && String(columns).includes("messages(")),
  )!;
  // One message per thread, the newest: the limit is on the messages, not on the threads.
  expect(newest.calls).toContainEqual([
    "order",
    "created_at",
    { referencedTable: "messages", ascending: false },
  ]);
  expect(newest.calls).toContainEqual(["limit", 1, { referencedTable: "messages" }]);
  const messages = h.reads.filter((r) => r.table === "messages");
  expect(messages).toHaveLength(1);
  expect(messages[0]!.calls).toContainEqual(["is", "read_at", null]);
  expect(messages[0]!.calls).toContainEqual(["neq", "sender_id", ME]);
  expect(messages[0]!.calls).toContainEqual(["limit", 1000]);
});

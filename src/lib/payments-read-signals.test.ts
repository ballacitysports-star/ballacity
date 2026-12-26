import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The payments.ts reads that pages try until they answer (readUntilAnswered, src/lib/read-retry.ts) take the try's
 * AbortSignal and send it with their request, so a try that is no longer wanted ends its HTTP request instead of
 * leaving it open. A cancelled request makes the read throw: it never answers "no row" or "no methods". With a signal a
 * read sends the same request (URL, method and body) as without one. Run on the real supabase-js client, with a
 * stand-in for fetch (nothing leaves the process) and the session read stubbed.
 */
type Sent = {
  url: string;
  method: string;
  body: unknown;
  signal: AbortSignal | undefined;
  answer: (rows: unknown[]) => void;
};
const net = vi.hoisted(() => {
  const sent: Sent[] = [];
  /** Like fetch: a request stays out until it is answered, and its signal's abort rejects it with the abort reason. */
  const standIn = (input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      sent.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ?? null,
        signal,
        answer: (rows) =>
          resolve(
            new Response(JSON.stringify(rows), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
      });
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  return { sent, standIn };
});

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => "host-1" }));
vi.mock("@/integrations/supabase/client", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  return {
    supabase: createClient("https://project.supabase.co", "anon-key", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: net.standIn as typeof fetch },
    }),
  };
});

const payments = await import("@/lib/payments");

const METHOD = { id: "m-venmo", host_id: "host-1", payment_type: "venmo", is_enabled: true };
const PAYPAL = { host_id: "host-1", merchant_id: "ABC123DEF456G", email: null, connected_at: "" };
const SETTINGS = { id: "s1", game_id: "g1", host_id: "host-1", requires_approval: true };

const READS = [
  {
    name: "listMyPaymentMethods",
    read: (signal?: AbortSignal) => payments.listMyPaymentMethods(signal),
    table: "host_payment_methods",
    query: "select=*&host_id=eq.host-1&order=created_at.asc",
    rows: [METHOD],
    answer: [METHOD] as unknown,
  },
  {
    name: "getMyPayPalAccount",
    read: (signal?: AbortSignal) => payments.getMyPayPalAccount(signal),
    table: "host_paypal_accounts",
    query: "select=*&host_id=eq.host-1",
    rows: [PAYPAL],
    answer: PAYPAL,
  },
  {
    name: "getGamePaymentSettings",
    read: (signal?: AbortSignal) => payments.getGamePaymentSettings("g1", signal),
    table: "game_payment_settings",
    // The newest row only: maybeSingle fails on two.
    query: "select=*&game_id=eq.g1&order=created_at.desc&limit=1",
    rows: [SETTINGS],
    answer: SETTINGS,
  },
  {
    name: "getMyGamePaymentSettings",
    read: (signal?: AbortSignal) => payments.getMyGamePaymentSettings("g1", signal),
    table: "game_payment_settings",
    // The signed-in host's own row, not another host's.
    query: "select=*&game_id=eq.g1&host_id=eq.host-1",
    rows: [SETTINGS],
    answer: SETTINGS,
  },
];

beforeEach(() => {
  net.sent.length = 0;
});

describe.each(READS)("$name with a signal", ({ read, table, query, rows, answer }) => {
  it("sends the signal with its one request, and answers what the request answers", async () => {
    const controller = new AbortController();
    const pending = read(controller.signal);
    await vi.waitFor(() => expect(net.sent).toHaveLength(1));
    expect(net.sent[0]!.url).toBe(`https://project.supabase.co/rest/v1/${table}?${query}`);
    expect(net.sent[0]!.signal).toBe(controller.signal);
    net.sent[0]!.answer(rows);
    await expect(pending).resolves.toEqual(answer);
    expect(net.sent).toHaveLength(1);
  });

  it("sends the same request as it sends with no signal", async () => {
    const plain = read(undefined);
    await vi.waitFor(() => expect(net.sent).toHaveLength(1));
    expect(net.sent[0]!.signal).toBeUndefined();
    net.sent[0]!.answer(rows);
    await expect(plain).resolves.toEqual(answer);
    const controller = new AbortController();
    const pending = read(controller.signal);
    await vi.waitFor(() => expect(net.sent).toHaveLength(2));
    const request = ({ url, method, body }: Sent) => ({ url, method, body });
    expect(request(net.sent[1]!)).toEqual(request(net.sent[0]!));
    expect(net.sent[1]!.signal).toBe(controller.signal);
    net.sent[1]!.answer(rows);
    await expect(pending).resolves.toEqual(answer);
  });

  it("throws when the signal cancels its request, never answering 'none'", async () => {
    const controller = new AbortController();
    const pending = read(controller.signal);
    // Settled either way, so a read that let its request run on is not left out after the test.
    pending.catch(() => {});
    await vi.waitFor(() => expect(net.sent).toHaveLength(1));
    controller.abort();
    // A request the abort did not end answers here with no rows ("no row", "no methods").
    net.sent[0]!.answer([]);
    await expect(pending).rejects.toMatchObject({ message: expect.stringMatching(/AbortError/) });
  });

  it("throws when its signal was cancelled before it started, never answering 'none'", async () => {
    const controller = new AbortController();
    controller.abort();
    const pending = read(controller.signal);
    pending.catch(() => {});
    // fetch with an aborted signal rejects without a request; one that went out anyway answers with no rows here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const req of net.sent) req.answer([]);
    await expect(pending).rejects.toMatchObject({ message: expect.stringMatching(/AbortError/) });
  });
});

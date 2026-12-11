/**
 * superadminCheck decides whether /superadmin shows the control center or sends the member home. A failed
 * is_superadmin read must not read as "not a superadmin" (that sends a real superadmin home), and it must never read
 * as "a superadmin" either: it throws, so the page retries and then offers "Try again". These run the real server
 * function with the database faked. A server function is its handler here.
 */
import { describe, expect, it, vi } from "vitest";

const USER = "33333333-3333-4333-8333-333333333333";

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

import { superadminCheck } from "./superadmin.functions";

type RpcAnswer = { data: unknown; error: { message: string } | null };

function check(answer: RpcAnswer) {
  const rpc = vi.fn(async () => answer);
  const run = superadminCheck as unknown as (arg: {
    data: unknown;
    context: unknown;
  }) => Promise<{ isSuperadmin: boolean; userId: string }>;
  return { rpc, result: run({ data: undefined, context: { userId: USER, supabase: { rpc } } }) };
}

describe("superadminCheck", () => {
  it("throws when the is_superadmin read fails, instead of answering not a superadmin", async () => {
    const { rpc, result } = check({
      data: null,
      error: { message: "canceling statement due to statement timeout" },
    });
    await expect(result).rejects.toThrow("canceling statement due to statement timeout");
    expect(rpc).toHaveBeenCalledWith("is_superadmin", { _user_id: USER });
  });

  it("throws on an error even when data says true: an error never grants access", async () => {
    const { result } = check({ data: true, error: { message: "upstream failure" } });
    await expect(result).rejects.toThrow("upstream failure");
  });

  it("answers a superadmin when the read says true", async () => {
    const { rpc, result } = check({ data: true, error: null });
    await expect(result).resolves.toEqual({ isSuperadmin: true, userId: USER });
    expect(rpc).toHaveBeenCalledWith("is_superadmin", { _user_id: USER });
  });

  it.each([null, false])("answers not a superadmin when the read says %s", async (data) => {
    const { result } = check({ data, error: null });
    await expect(result).resolves.toEqual({ isSuperadmin: false, userId: USER });
  });

  it("grants nothing for a truthy answer that is not true", async () => {
    const { result } = check({ data: "true", error: null });
    await expect(result).resolves.toEqual({ isSuperadmin: false, userId: USER });
  });
});

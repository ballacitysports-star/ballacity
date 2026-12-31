// @vitest-environment jsdom
/**
 * useAccountType reads the type once per member. The record of who is signed in is replaced while the same person
 * stays signed in (their sign-up hint is cleared right after the setup opens, a password is changed in another tab).
 * Reading the type again then put the page that waits on it back to "Loading", which closed the profile setup the
 * member was filling in and opened it again on its first step.
 */
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const env = vi.hoisted(() => ({
  user: null as { id: string; updated_at?: string } | null,
  /** The members whose type was read, in order. */
  reads: [] as string[],
  /** How often the page behind the type was opened anew. */
  opened: 0,
  /** Holds back the answer for a member until it is released. */
  hold: {} as Record<string, Promise<void>>,
}));
const TYPES: Record<string, string> = { me: "team", kid: "player" };

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: (_column: string, id: string) => ({
          maybeSingle: async () => {
            env.reads.push(id);
            await env.hold[id];
            return { data: { account_type: TYPES[id] ?? null }, error: null };
          },
        }),
      }),
    }),
  },
}));

import { useAccountType } from "@/lib/account-type";

/** What a page shows once the type is known, as the profile setup is: closed and opened again, it starts over. */
function Setup({ type }: { type: string }) {
  useEffect(() => {
    env.opened += 1;
  }, []);
  return <p>{type}</p>;
}
function Page() {
  const { accountType, loading } = useAccountType();
  return loading ? <p>Loading</p> : <Setup type={accountType ?? "none"} />;
}
const settle = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
  Object.assign(env, {
    user: { id: "me", updated_at: "2026-11-01T00:00:00Z" },
    reads: [],
    opened: 0,
    hold: {},
  });
});
afterEach(cleanup);

describe("useAccountType", () => {
  it("keeps its answer, and the page behind it open, when the record of the same member is replaced", async () => {
    const { rerender } = render(<Page />);
    expect(screen.getByText("Loading")).toBeTruthy();
    await settle();
    expect(screen.getByText("team")).toBeTruthy();

    env.user = { id: "me", updated_at: "2026-11-01T00:05:00Z" };
    rerender(<Page />);
    expect(screen.queryByText("Loading")).toBeNull();
    await settle();
    expect(screen.getByText("team")).toBeTruthy();
    expect(env.reads).toEqual(["me"]);
    expect(env.opened).toBe(1);
  });

  it("reads again for another member, and waits for the answer", async () => {
    const { rerender } = render(<Page />);
    await settle();
    env.user = { id: "kid" };
    rerender(<Page />);
    expect(screen.getByText("Loading")).toBeTruthy();
    await settle();
    expect(screen.getByText("player")).toBeTruthy();
    expect(env.reads).toEqual(["me", "kid"]);
  });

  it("does not take a late answer for the member who was signed in before", async () => {
    let release!: () => void;
    env.hold.me = new Promise((r) => (release = r));
    const { rerender } = render(<Page />);
    await settle();
    expect(screen.getByText("Loading")).toBeTruthy();

    env.user = { id: "kid" };
    rerender(<Page />);
    await settle();
    expect(screen.getByText("player")).toBeTruthy();
    await act(async () => release());
    await settle();
    expect(screen.getByText("player")).toBeTruthy();
  });

  it("has no type, and reads nothing, when nobody is signed in", async () => {
    env.user = null;
    render(<Page />);
    await settle();
    expect(screen.getByText("none")).toBeTruthy();
    expect(env.reads).toEqual([]);
  });
});

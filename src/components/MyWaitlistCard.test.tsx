// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const db = vi.hoisted(() => ({
  /** Null also when the session could not be read. */
  userId: "me" as string | null,
  /** What the next read of each table answers. */
  answers: {} as Record<string, { data: unknown; error: unknown }>,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "order"]) b[m] = () => b;
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve(db.answers[table]).then(ok);
      return b;
    },
  },
}));
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => db.userId }));
vi.mock("@/components/WaitlistManager", () => ({ WaitlistStatusPill: () => null }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));

import { MyWaitlistCard } from "./MyWaitlistCard";

const ROW = {
  id: "w1",
  game_id: "g1",
  position: "Goalkeeper",
  user_id: "me",
  created_at: "2026-11-19T10:00:00Z",
  status: "waiting",
  reviewed_at: null,
};
const FAILED = "Couldn't load your waitlist spots.";
const settle = () => act(async () => {});

beforeEach(() => {
  db.userId = "me";
  db.answers = {
    game_position_waitlist: { data: [ROW], error: null },
    hosted_games: { data: [{ id: "g1", title: "Sunday run" }], error: null },
  };
});
afterEach(cleanup);

describe("MyWaitlistCard", () => {
  it("a failed read says so with Try again, not nothing at all", async () => {
    db.answers.game_position_waitlist = { data: null, error: { message: "timeout" } };
    render(<MyWaitlistCard />);
    await settle();
    expect(screen.getByRole("alert").textContent).toContain(FAILED);

    db.answers.game_position_waitlist = { data: [ROW], error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Sunday run")).toBeTruthy();
  });

  it("a session that could not be read says so too", async () => {
    db.userId = null;
    render(<MyWaitlistCard />);
    await settle();
    expect(screen.getByRole("alert").textContent).toContain(FAILED);
    db.userId = "me";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Sunday run")).toBeTruthy();
  });

  it("is left out when the read answered with none", async () => {
    db.answers.game_position_waitlist = { data: [], error: null };
    const { container } = render(<MyWaitlistCard />);
    await settle();
    expect(container.textContent).toBe("");
  });
});

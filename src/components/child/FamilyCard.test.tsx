// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => <span /> }));

const answered = () => ({
  all: [] as unknown[],
  needsAction: [] as unknown[],
  isLoading: false,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
});
const state = vi.hoisted(() => ({
  roster: {} as {
    all: unknown[];
    needsAction: unknown[];
    isLoading: boolean;
    isPending: boolean;
    isError: boolean;
    isFetching: boolean;
    refetch: () => unknown;
  },
  pending: { invites: 0, requests: 0, waitingChildren: 0, total: 0 },
}));
vi.mock("@/lib/family-roster", () => ({ useFamilyRoster: () => state.roster }));
vi.mock("@/lib/use-family-pending", () => ({
  useFamilyPending: () => ({ pending: state.pending, isLoading: false }),
}));

import { FamilyCard } from "./FamilyCard";

const entry = (name: string, needsGuardian: boolean, statusLabel: string) => ({
  child: { childUserId: name, displayName: name, avatarUrl: null },
  needsGuardian,
  statusLabel,
});

beforeEach(() => {
  state.roster = answered();
});
afterEach(() => {
  cleanup();
  state.pending = { invites: 0, requests: 0, waitingChildren: 0, total: 0 };
});

describe("FamilyCard", () => {
  it("lists each child with where they stand, and links into the Parent Center", () => {
    state.roster.all = [
      entry("Nathaniel", false, "Approved"),
      entry("Ava", true, "Waiting on your approval"),
    ];
    render(<FamilyCard />);
    expect(screen.getByText("Nathaniel")).toBeTruthy();
    expect(screen.getByText("Ava")).toBeTruthy();
    expect(screen.getByText("Waiting on your approval")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Parent Center" }).getAttribute("href")).toBe(
      "/parent",
    );
  });

  it("says how much is waiting on the parent", () => {
    state.roster.all = [entry("Ava", true, "Waiting on your approval")];
    state.pending = { invites: 1, requests: 2, waitingChildren: 1, total: 4 };
    render(<FamilyCard />);
    expect(screen.getByText("4 waiting on you")).toBeTruthy();
    expect(
      screen.getByText("1 child needs your approval · 2 game requests · 1 team invite"),
    ).toBeTruthy();
  });

  it("shows no 'waiting' pill when nothing is", () => {
    state.roster.all = [entry("Nathaniel", false, "Approved")];
    render(<FamilyCard />);
    expect(screen.queryByText(/waiting on you/)).toBeNull();
  });

  it("invites a parent with no children yet to add one", () => {
    render(<FamilyCard />);
    expect(screen.getByText(/No children linked yet/)).toBeTruthy();
  });

  it("says the children could not be loaded, with a retry, rather than 'No children linked yet'", () => {
    state.roster = { ...answered(), isError: true };
    render(<FamilyCard />);
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Couldn't load your children.")).toBeTruthy();
    expect(within(alert).getByText("Check your connection, then try again.")).toBeTruthy();
    expect(screen.queryByText(/No children linked yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(state.roster.refetch).toHaveBeenCalledTimes(1);
  });

  it("shows the error, not an earlier list, when a later read fails, and keeps the retry disabled while it runs", () => {
    state.roster = {
      ...answered(),
      all: [entry("Nathaniel", false, "Approved")],
      isError: true,
      isFetching: true,
    };
    render(<FamilyCard />);
    expect(screen.queryByText("Nathaniel")).toBeNull();
    const retrying = screen.getByRole("button", { name: "Retrying…" }) as HTMLButtonElement;
    expect(retrying.disabled).toBe(true);
  });

  it("says it is loading, not 'No children linked yet', before the read has answered", () => {
    state.roster = { ...answered(), isPending: true };
    render(<FamilyCard />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/No children linked yet/)).toBeNull();
  });
});

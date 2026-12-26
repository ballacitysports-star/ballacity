// @vitest-environment jsdom
/**
 * The Parent Center's "Your kids' games and teams". The section waited on isLoading, which is false while a read is
 * paused offline, so a guardian offline before the first answer was told "No linked children yet", and a failed
 * refresh took the activity off screen for the error. It now waits for an answer: loading until one (offline
 * included), the error with Try again after a failed read, "No linked children yet" only for a read that answered with
 * none, and a failed refresh keeps the activity. "Sign for …" comes only from an answer.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ChildActivity } from "@/lib/guardian-activity.functions";

const listActivity = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "guardian-1" } }) }));
vi.mock("@/lib/guardian-activity.functions", () => ({
  listChildrenActivity: () => listActivity(),
  cancelChildGame: vi.fn(),
}));
vi.mock("@/components/child/ChildTryoutsSection", () => ({ ChildTryoutsSection: () => null }));
vi.mock("@/components/child/GuardianVideoUploadDialog", () => ({
  GuardianVideoUploadDialog: () => null,
}));
vi.mock("@/components/child/CancelForChildDialog", () => ({ CancelForChildDialog: () => null }));
vi.mock("@/components/team/SignWaiverDialog", () => ({ SignWaiverDialog: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ChildrenActivitySection } from "./ChildrenActivitySection";

const NO_CHILDREN = "No linked children yet";
const ERROR_TITLE = "Couldn't load activity.";
const EMPTY_SECTIONS = [
  "No upcoming games.",
  "Not on a team yet.",
  "No team invites.",
  "No team waivers to sign.",
  "No team updates yet.",
];

const kid = (): ChildActivity => ({
  childUserId: "kid-1",
  name: "Kid Smith",
  avatarUrl: null,
  teams: [{ teamId: "t1", name: "Hawks", role: "player", jersey: 7, position: null }],
  upcoming: [
    {
      gameId: "g1",
      title: "Saturday Run",
      sport: "basketball",
      date: new Date(Date.now() + 864e5).toISOString(),
      location: null,
      status: "joined",
      cancelCutoffMin: 0,
    },
  ],
  recent: [],
  invites: [],
  waivers: [
    {
      teamId: "t1",
      teamName: "Hawks",
      waiverId: "w-unsigned",
      title: "Season waiver",
      version: "1",
      content: "…",
      signedAt: null,
      signedByGuardian: false,
    },
  ],
  updates: [],
  tryouts: [],
});

function renderSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <ChildrenActivitySection />
    </QueryClientProvider>,
  );
  return qc;
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

function expectNoActivity() {
  expect(screen.queryByText(NO_CHILDREN)).toBeNull();
  for (const sentence of EMPTY_SECTIONS) expect(screen.queryByText(sentence)).toBeNull();
  expect(screen.queryByText("Saturday Run")).toBeNull();
  expect(screen.queryByRole("button", { name: /Sign for/ })).toBeNull();
}

beforeEach(() => {
  listActivity.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("ChildrenActivitySection", () => {
  it("shows the activity from the answer, with Sign for only on an unsigned waiver", async () => {
    listActivity.mockResolvedValue([kid()]);
    renderSection();
    expect(await screen.findByText("Saturday Run")).toBeTruthy();
    expect(screen.getByText("Hawks")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign for Kid" })).toBeTruthy();
    expect(screen.queryByText(NO_CHILDREN)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says No linked children yet only for a read that answered with none", async () => {
    listActivity.mockResolvedValue([]);
    renderSection();
    expect(await screen.findByText(NO_CHILDREN)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading activity" })).toBeNull();
  });

  it("is loading, not No linked children yet, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    listActivity.mockResolvedValue([kid()]);
    renderSection();
    await settle();
    expect(screen.getByRole("status", { name: "Loading activity" })).toBeTruthy();
    expect(listActivity).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoActivity();
  });

  it("shows the error with Try again after a failed read, never an empty section", async () => {
    listActivity.mockRejectedValue(new Error("permission denied for table team_members"));
    renderSection();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(ERROR_TITLE);
    expect(alert.textContent).not.toContain("permission denied");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading activity" })).toBeNull();
    expectNoActivity();
  });

  it("reads again on Try again, then shows the answer", async () => {
    listActivity.mockRejectedValue(new Error("boom"));
    renderSection();
    const retry = await screen.findByRole("button", { name: "Try again" });
    listActivity.mockResolvedValue([kid()]);
    fireEvent.click(retry);
    expect(await screen.findByText("Saturday Run")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the activity on screen, with no alert, when a later refresh fails", async () => {
    listActivity.mockResolvedValueOnce([kid()]).mockRejectedValue(new Error("boom"));
    const qc = renderSection();
    expect(await screen.findByText("Saturday Run")).toBeTruthy();
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["guardian-activity"] });
    });
    await settle();
    expect(qc.getQueryState(["guardian-activity"])?.status).toBe("error");
    expect(screen.getByText("Saturday Run")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign for Kid" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

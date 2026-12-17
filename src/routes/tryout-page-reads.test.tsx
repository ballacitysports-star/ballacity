// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * /tryouts/:postId when the member's registrations read fails. A failed read is not "not registered": the page says it
 * couldn't load them, with Try again, and a full event still opens the dialog (which reads the registration itself)
 * so a registered member can manage or cancel theirs. Once the registrations answer, a full event is closed again.
 */
const env = vi.hoisted(() => ({
  getTryout: vi.fn(),
  myResult: vi.fn(),
  mine: vi.fn(),
  ctx: vi.fn(),
  user: { id: "u1" } as { id: string } | null,
}));

const POST = "55555555-5555-4555-8555-555555555555";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ postId: POST }),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: () => Promise.resolve({ data: false, error: null }) },
}));
vi.mock("@/lib/tryouts.functions", () => ({
  getTryout: (arg: unknown) => env.getTryout(arg),
  getMyTryoutResult: (arg: unknown) => env.myResult(arg),
  listMyTryoutRegistrations: () => env.mine(),
  getTryoutRsvpContext: (arg: unknown) => env.ctx(arg),
  listUpcomingTryouts: vi.fn(),
  rsvpTryout: vi.fn(),
  cancelTryoutRsvp: vi.fn(),
  listMyManagedTeams: vi.fn(),
}));
vi.mock("@/lib/team-posts.functions", () => ({ createTeamPost: vi.fn() }));
vi.mock("@/components/DraftWithAi", () => ({ DraftWithAi: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }));

type Page = { options: { component: () => ReactNode } };
const TryoutPage = ((await import("@/routes/tryouts.$postId")).Route as unknown as Page).options
  .component;

const FULL = {
  id: POST,
  kind: "tryout" as const,
  title: "Fall tryout",
  body: null,
  teamId: "team-1",
  teamName: "Hawks",
  eventDate: new Date(Date.now() + 3 * 864e5).toISOString(),
  location: null,
  venueHidden: false,
  spotsMax: 10,
  spotsTaken: 10,
  price: null,
  cancelCutoffMin: 0,
  refundRule: null,
  lateRefundPct: null,
};
const MINE_FAILED = new Error("Couldn't load your tryout registrations. Please try again.");

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["tryouts", "one", POST], FULL);
  return render(
    <QueryClientProvider client={qc}>
      <TryoutPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  env.user = { id: "u1" };
  env.getTryout.mockResolvedValue(FULL);
  env.myResult.mockResolvedValue(null);
  env.ctx.mockResolvedValue({ waiver: null, children: [], registered: ["u1"], signed: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  env.mine.mockReset();
});

describe("/tryouts/:postId registrations", () => {
  it("a failed read is flagged with Try again, never read as 'not registered'", async () => {
    env.mine.mockRejectedValue(MINE_FAILED);
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your tryout registrations.");
    expect(alert.textContent).not.toContain("Please try again.");

    env.mine.mockResolvedValue([POST]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("button", { name: "Registered ✓ · Manage or cancel" }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a full event still opens the dialog while the registrations are unknown, so a member can cancel", async () => {
    env.mine.mockRejectedValue(MINE_FAILED);
    show();
    await screen.findByRole("alert");
    const button = screen.getByRole("button", { name: "Full" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Cancel registration" })).toBeTruthy();
  });

  it("a full event is closed once the registrations answer and the member is not registered", async () => {
    env.mine.mockResolvedValue([]);
    show();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Full" })).toHaveProperty("disabled", true),
    );
    expect(env.mine).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a registered member sees Manage or cancel", async () => {
    env.mine.mockResolvedValue([POST]);
    show();
    expect(
      await screen.findByRole("button", { name: "Registered ✓ · Manage or cancel" }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a visitor who is not signed in sees a closed full event and no registrations read", async () => {
    env.user = null;
    show();
    expect(await screen.findByRole("button", { name: "Full" })).toHaveProperty("disabled", true);
    expect(env.mine).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

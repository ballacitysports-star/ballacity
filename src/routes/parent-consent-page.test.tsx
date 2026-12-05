// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The guardian's approval page (/parent/consent/:token). A lookup that failed used to show "This approval link is no
 * longer valid." with nothing to do, so a guardian with a good link took it for a dead one. It now shows a retry state;
 * the "no longer valid" text is for an answer that says so, and for a link the server refuses as malformed. Rendered,
 * not read from source.
 */
const env = vi.hoisted(() => ({
  lookup: vi.fn(),
  approve: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ token: "a".repeat(64) }),
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/child-safety.functions", () => ({
  lookupConsentRequest: (arg: unknown) => env.lookup(arg),
  approveConsentAsGuardian: (arg: unknown) => env.approve(arg),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null, loading: false }) }));
vi.mock("@/lib/age-verification", () => ({
  CHILD_CONSENT_ROUTE: "/onboarding/child",
  needsAgeGate: () => false,
  useMyAgeStatus: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }),
}));
vi.mock("@/components/onboarding/AgeGateScreen", () => ({ AgeGateScreen: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { Route } from "@/routes/parent.consent.$token";

const ConsentPage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const NO_LONGER_VALID = "This approval link is no longer valid.";
const LINK_CHECK_FAILED = "Couldn't check this link right now. Please try again.";
const APPROVING = "What you are approving";

const valid = {
  valid: true,
  reason: null,
  status: "pending",
  childDisplayName: "Sam",
  parentEmailMasked: "p*****@example.test",
  requestedAt: "2026-12-01T00:00:00Z",
};

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ConsentPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  env.lookup.mockReset();
  env.approve.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("parent consent page: looking up the link", () => {
  it("offers a retry, never 'no longer valid', when the lookup fails, and shows the request once a retry answers", async () => {
    env.lookup.mockRejectedValueOnce(new Error(LINK_CHECK_FAILED));
    let answer: (v: typeof valid) => void = () => {};
    env.lookup.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    show();

    expect(await screen.findByText(LINK_CHECK_FAILED)).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
    expect(screen.queryByText(APPROVING)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Checking this link…")).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
    await act(async () => answer(valid));

    expect(await screen.findByText(APPROVING)).toBeTruthy();
    expect(screen.queryByText(LINK_CHECK_FAILED)).toBeNull();
    expect(env.lookup).toHaveBeenCalledTimes(2);
    expect(env.lookup).toHaveBeenLastCalledWith({ data: { token: "a".repeat(64) } });
  });

  it("says the network is down when the lookup could not reach the server, with the same retry", async () => {
    env.lookup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    show();
    expect(
      await screen.findByText("We couldn't connect. Check your internet connection and try again."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
  });

  it("still says 'no longer valid' when the answer is that there is no such request", async () => {
    env.lookup.mockResolvedValueOnce({
      valid: false,
      reason: NO_LONGER_VALID,
      status: null,
      childDisplayName: null,
      parentEmailMasked: null,
      requestedAt: null,
    });
    show();
    expect(await screen.findByText(NO_LONGER_VALID)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("still says 'no longer valid' for a malformed link, which the server refuses as bad input", async () => {
    env.lookup.mockRejectedValueOnce(
      new Error(
        JSON.stringify([
          {
            origin: "string",
            code: "too_small",
            minimum: 16,
            inclusive: true,
            path: ["token"],
            message: "Too small: expected string to have >=16 characters",
          },
        ]),
      ),
    );
    show();
    expect(await screen.findByText(NO_LONGER_VALID)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps a request already on screen when a later refetch fails", async () => {
    env.lookup.mockResolvedValueOnce(valid);
    show();
    expect(await screen.findByText(APPROVING)).toBeTruthy();

    env.lookup.mockRejectedValueOnce(new Error(LINK_CHECK_FAILED));
    await act(async () => {
      await qc.refetchQueries();
      // React Query hands the new state to the page on a timer, not when the refetch settles.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // The refetch did fail, and the page has had that state.
    expect(qc.getQueryState(["consent-lookup", "a".repeat(64)])?.status).toBe("error");
    expect(env.lookup).toHaveBeenCalledTimes(2);
    expect(screen.getByText(APPROVING)).toBeTruthy();
    expect(screen.queryByText(LINK_CHECK_FAILED)).toBeNull();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
  });
});

// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";

/**
 * The guardian's approval page (/parent/consent/:token). A lookup that failed used to show "This approval link is no
 * longer valid." with nothing to do, so a guardian with a good link took it for a dead one. So did a lookup React Query
 * held while the browser was offline. Both now show a retry state; the "no longer valid" text is for an answer that
 * says so, and for a link the server refuses as malformed. Rendered, not read from source.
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
const OFFLINE = "We couldn't connect. Check your internet connection and try again.";
const KEY = ["consent-lookup", "a".repeat(64)];

const valid = {
  valid: true,
  reason: null,
  status: "pending",
  childDisplayName: "Sam",
  parentEmailMasked: "p*****@example.test",
  requestedAt: "2026-12-01T00:00:00Z",
};

let qc: QueryClient;
function show(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  qc = client;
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

describe("parent consent page: while the browser is offline or the tab is hidden", () => {
  // The app's QueryClient (src/router.tsx) is a plain `new QueryClient()`: 3 retries and networkMode "online". When the
  // browser reports it is offline, or the tab is hidden between retries, React Query does not fail the lookup. It
  // holds it (fetchStatus "paused", no data and no error) until the connection or the tab comes back. Only the retry
  // delay is shortened here.
  const showWithAppDefaults = () =>
    show(new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } }));

  afterEach(() => {
    onlineManager.setOnline(true);
    focusManager.setFocused(undefined);
  });

  it("offers a retry, never 'no longer valid', when the connection drops during the lookup, and goes on once it is back", async () => {
    env.lookup.mockImplementationOnce(async () => {
      onlineManager.setOnline(false);
      throw new TypeError("Failed to fetch");
    });
    env.lookup.mockResolvedValueOnce(valid);
    showWithAppDefaults();

    expect(await screen.findByText(OFFLINE)).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
    expect(screen.queryByText(APPROVING)).toBeNull();
    expect(env.lookup).toHaveBeenCalledTimes(1);

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText(APPROVING)).toBeTruthy();
    expect(screen.queryByText(OFFLINE)).toBeNull();
    expect(env.lookup).toHaveBeenCalledTimes(2);
  });

  it("offers a retry, never 'no longer valid', when the page opens offline, and looks the link up once back online", async () => {
    onlineManager.setOnline(false);
    env.lookup.mockResolvedValueOnce(valid);
    showWithAppDefaults();

    expect(await screen.findByText(OFFLINE)).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();
    // Still offline, so Try again cannot reach the server: nothing is called and nothing else is shown.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(env.lookup).not.toHaveBeenCalled();
    expect(screen.getByText(OFFLINE)).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText(APPROVING)).toBeTruthy();
    expect(env.lookup).toHaveBeenCalledTimes(1);
  });

  it("never says 'no longer valid' while a retry waits for a hidden tab, and goes on once the tab is shown", async () => {
    env.lookup.mockImplementationOnce(async () => {
      focusManager.setFocused(false);
      throw new Error(LINK_CHECK_FAILED);
    });
    env.lookup.mockResolvedValueOnce(valid);
    showWithAppDefaults();

    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(screen.queryByText(NO_LONGER_VALID)).toBeNull();

    act(() => focusManager.setFocused(true));
    expect(await screen.findByText(APPROVING)).toBeTruthy();
    expect(env.lookup).toHaveBeenCalledTimes(2);
  });
});

// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_AGE_POLICY } from "@/lib/child-policy";

/**
 * The child's consent screen (/onboarding/child). A consent-status read that failed, or that React Query held while
 * offline, used to show "Ask your parent or guardian" and the request form, as if nothing had been asked: sending
 * again replaces the link the parent already has. Everything below the intro now waits for an answer; a failure
 * offers Try again. Rendered, not read from source.
 */
const env = vi.hoisted(() => ({
  status: vi.fn(),
  request: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/child-safety.functions", () => ({
  getMyChildStatus: () => env.status(),
  requestParentalConsent: (arg: unknown) => env.request(arg),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "kid" }, loading: false }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { Route } from "@/routes/onboarding.child";

const ChildOnboardingPage = (Route as unknown as { options: { component: () => ReactNode } })
  .options.component;

const KEY = ["child-status", "kid"];
const CHECKING = "Checking your account…";
const FAILED = "Couldn't check your account.";
const ASK = "Ask your parent or guardian";
const ASK_AGAIN = "Send a new approval request";
const NOT_NOW = "Not now — let me look around first";
const WAITING = "Waiting for approval";
const CREATE = "Create approval request";

const consent = (status: "pending" | "approved") => ({
  status,
  method: "email_plus",
  parentEmail: "parent@example.test",
  requestedAt: "2026-12-01T00:00:00Z",
  approvedAt: status === "approved" ? "2026-12-02T00:00:00Z" : null,
  revokedAt: null,
  reverifyAt: null,
});
const answer = (c: ReturnType<typeof consent> | null) => ({
  cohort: "child_under_13",
  ageReviewRequired: false,
  jurisdiction: "US_FEDERAL",
  consent: c,
  controls: null,
  policy: DEFAULT_AGE_POLICY,
  hasBirthday: true,
});

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ChildOnboardingPage />
    </QueryClientProvider>,
  );
}

/** Nothing that acts on a consent answer is on screen. */
function expectNoAnswerViews() {
  for (const text of [ASK, ASK_AGAIN, NOT_NOW, WAITING, "Approved"]) {
    expect(screen.queryByText(text)).toBeNull();
  }
  expect(screen.queryByRole("button", { name: CREATE })).toBeNull();
  expect(screen.queryByLabelText("Their email address")).toBeNull();
}

beforeEach(() => {
  env.status.mockReset();
  env.request.mockReset();
  onlineManager.setOnline(true);
});
afterEach(() => {
  cleanup();
  qc?.clear();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
});

describe("child consent screen: before an answer", () => {
  it("says Checking your account…, with no form or Not now, while the read is held offline", async () => {
    onlineManager.setOnline(false);
    env.status.mockResolvedValue(answer(null));
    show();

    expect(screen.getByText(CHECKING)).toBeTruthy();
    expectNoAnswerViews();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(env.status).not.toHaveBeenCalled();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText(ASK)).toBeTruthy();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  it("offers Try again, never the form, when the read fails, and shows the answer once a retry gets one", async () => {
    env.status.mockRejectedValueOnce(new Error("Couldn't load your account."));
    let resolve: (v: ReturnType<typeof answer>) => void = () => {};
    env.status.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    show();

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("It's usually temporary — try again in a moment.")).toBeTruthy();
    expect(screen.queryByText(CHECKING)).toBeNull();
    expectNoAnswerViews();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(CHECKING)).toBeTruthy();
    expectNoAnswerViews();

    await act(async () => resolve(answer(consent("pending"))));
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.getByText(ASK_AGAIN)).toBeTruthy();
    expect(screen.getByText(NOT_NOW)).toBeTruthy();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(env.status).toHaveBeenCalledTimes(2);
  });
});

describe("child consent screen: from an answer", () => {
  it("asks for a parent, with the form and Not now, when nothing has been asked yet", async () => {
    env.status.mockResolvedValue(answer(null));
    show();
    expect(await screen.findByText(ASK)).toBeTruthy();
    expect(screen.getByRole("button", { name: CREATE })).toBeTruthy();
    expect(screen.getByText(NOT_NOW)).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("says who it is waiting for while a request is pending", async () => {
    env.status.mockResolvedValue(answer(consent("pending")));
    show();
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.getByText(/We're waiting for parent@example.test to approve\./)).toBeTruthy();
    expect(screen.getByText(ASK_AGAIN)).toBeTruthy();
  });

  it("says Approved, with no form and no Not now, once approved", async () => {
    env.status.mockResolvedValue(answer(consent("approved")));
    show();
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(screen.getByText("Go to BallaCity")).toBeTruthy();
    expect(screen.queryByText(ASK)).toBeNull();
    expect(screen.queryByText(NOT_NOW)).toBeNull();
    expect(screen.queryByRole("button", { name: CREATE })).toBeNull();
  });

  it("keeps the answer it has when a later refresh fails", async () => {
    env.status.mockResolvedValueOnce(answer(consent("pending")));
    show();
    expect(await screen.findByText(WAITING)).toBeTruthy();

    env.status.mockRejectedValueOnce(new Error("Couldn't load your account."));
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      // React Query tells the page on a setTimeout(0) batch: let it run, so the page has seen the failure.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(screen.getByText(ASK_AGAIN)).toBeTruthy();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByText(ASK)).toBeNull();
  });
});

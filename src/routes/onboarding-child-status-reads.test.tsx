// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { FeatureKey } from "@/lib/child-policy";

/**
 * The child's consent screen, the consent banner and useMyChildStatus().can(...) on the real getMyChildStatus, with the
 * database faked. A failed consent read used to come back as "nothing asked yet", so the screen offered a new request
 * that would replace the link the parent already has. Now any of the status reads failing is an error: the screen
 * offers Try again and no form, the banner offers no approval link, and every feature check refuses. A later refresh
 * that fails keeps the answer already held.
 */
type Read = { data: unknown; error: unknown };

const h = vi.hoisted(() => ({
  /** Each read's answer, by `table(columns)` or `rpc:name`; a read with none answers ANSWERS' row. */
  reads: {} as Record<string, Read>,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useLocation: () => ({ pathname: "/games/g1" }),
}));
vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
  createServerFn: () => {
    const b = {
      middleware: () => b,
      inputValidator: () => b,
      handler:
        (fn: (ctx: { data: unknown; context: unknown }) => unknown) => (arg?: { data?: unknown }) =>
          fn({
            data: arg?.data,
            context: {
              userId: "kid",
              supabase: {
                rpc: async (name: string) => answer(`rpc:${name}`),
                from: (table: string) => query(table),
              },
            },
          }),
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "kid" }, loading: false }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { Route } from "@/routes/onboarding.child";
import { ChildConsentGate } from "@/components/child/ChildConsentGate";
import { useMyChildStatus } from "@/lib/child-safety";

const ChildOnboardingPage = (Route as unknown as { options: { component: () => ReactNode } })
  .options.component;

const READS = {
  context: "rpc:my_child_context",
  consent:
    "parental_consents(status, method, parent_email, requested_at, approved_at, revoked_at, reverify_at)",
  controls: "child_controls(*)",
  policy: "app_settings(value)",
};

/** A child under 13 whose request is with their parent. */
const ANSWERS: Record<string, Read> = {
  [READS.context]: {
    data: [{ cohort: "child_under_13", jurisdiction: "US_FEDERAL", has_birthday: true }],
    error: null,
  },
  [READS.consent]: {
    data: {
      status: "pending",
      method: "email_confirmation",
      parent_email: "parent@example.test",
      requested_at: "2026-12-01T00:00:00Z",
      approved_at: null,
      revoked_at: null,
      reverify_at: null,
    },
    error: null,
  },
  [READS.controls]: { data: null, error: null },
  [READS.policy]: { data: null, error: null },
};

function answer(name: string): Read {
  return h.reads[name] ?? ANSWERS[name] ?? { data: null, error: null };
}

/** A PostgREST maybeSingle() read that answers its `table(columns)` read, whatever filters it was given. */
function query(table: string) {
  let columns = "";
  const q: Record<string, unknown> = {};
  q.select = (c: string) => {
    columns = c;
    return q;
  };
  q.eq = () => q;
  q.maybeSingle = async () => answer(`${table}(${columns})`);
  return q;
}

const FEATURES: FeatureKey[] = [
  "game_participation",
  "game_hosting",
  "game_payments",
  "direct_messaging",
  "comments",
  "video_upload",
];

/** What each feature check answers, as the pages read it. */
function Features() {
  const { can } = useMyChildStatus();
  return (
    <ul aria-label="Feature checks">
      {FEATURES.map((f) => {
        const d = can(f);
        return <li key={f}>{`${f}: ${d.allowed ? "allowed" : `off · ${d.reason}`}`}</li>;
      })}
    </ul>
  );
}

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ChildConsentGate />
      <ChildOnboardingPage />
      <Features />
    </QueryClientProvider>,
  );
}

const FAILED = "Couldn't check your account.";
const STATUS_CHECK_FAILED = "Could not check your account status. Please try again.";
const ASK = "Ask your parent or guardian";
const ASK_AGAIN = "Send a new approval request";
const WAITING = "Waiting for approval";
const NOT_NOW = "Not now — let me look around first";

const KEY = ["child-status", "kid"];
/** What postgrest-js answers for a failed call: it does not throw. */
const timeout = () => ({
  data: null,
  error: { code: "57014", message: "canceling statement due to statement timeout" },
});

const featureLines = () =>
  within(screen.getByRole("list", { name: "Feature checks" }))
    .getAllByRole("listitem")
    .map((li) => li.textContent ?? "");

beforeEach(() => {
  h.reads = {};
  onlineManager.setOnline(true);
});
afterEach(() => {
  cleanup();
  qc?.clear();
  vi.clearAllMocks();
});

describe("child consent status: every read answers", () => {
  it("shows the request that is out, the banner's Check status, and features off until approval", async () => {
    show();
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.getByText(ASK_AGAIN)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Check status" }).getAttribute("href")).toBe(
      "/onboarding/child",
    );
    for (const line of featureLines()) {
      expect(line).toMatch(/: off · A parent or guardian must approve this account first\.$/);
    }
  });

  it("asks for a parent, with the form, when no request was found", async () => {
    h.reads[READS.consent] = { data: null, error: null };
    show();
    expect(await screen.findByText(ASK)).toBeTruthy();
    expect(screen.getByLabelText("Their email address")).toBeTruthy();
  });
});

describe.each(Object.entries(READS))("child consent status: the %s read fails", (_label, read) => {
  it("shows Try again and no request form, the banner offers no approval, and every feature stays off", async () => {
    h.reads[read] = timeout();
    show();

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // No request form, no answer views.
    for (const text of [ASK, ASK_AGAIN, WAITING, NOT_NOW, "Approved", "Go to BallaCity"]) {
      expect(screen.queryByText(text), text).toBeNull();
    }
    expect(screen.queryByLabelText("Their email address")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create approval request" })).toBeNull();
    // The banner: no Start approval or Check status link.
    expect(screen.queryByRole("link", { name: "Start approval" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Check status" })).toBeNull();
    // The gate does not open: every feature check refuses, in the fixed sentence.
    expect(featureLines()).toEqual(FEATURES.map((f) => `${f}: off · ${STATUS_CHECK_FAILED}`));
    expect(document.body.textContent).not.toContain("canceling statement");
  });
});

describe("child consent status: a later refresh fails", () => {
  const approvedChild: Record<string, Read> = {
    [READS.consent]: {
      data: {
        ...(ANSWERS[READS.consent].data as object),
        status: "approved",
        approved_at: "2026-12-02T00:00:00Z",
      },
      error: null,
    },
    // The guardian has turned games off.
    [READS.controls]: { data: { game_participation: false }, error: null },
  };
  const adult: Record<string, Read> = {
    [READS.context]: {
      data: [{ cohort: "adult", jurisdiction: "US_FEDERAL", has_birthday: true }],
      error: null,
    },
    [READS.consent]: { data: null, error: null },
  };

  it.each([
    [
      "an approved child",
      approvedChild,
      [
        "game_participation: off · A parent or guardian has turned this off.",
        "game_hosting: off · Not available for Under 13 accounts.",
        "game_payments: off · Not available for Under 13 accounts.",
        "direct_messaging: allowed",
        "comments: allowed",
        "video_upload: allowed",
      ],
    ],
    ["an adult", adult, FEATURES.map((f) => `${f}: allowed`)],
  ])(
    "every feature check for %s keeps its answer from the status held, not the failed check",
    async (_who, reads, held) => {
      Object.assign(h.reads, reads);
      show();
      await waitFor(() => expect(qc.getQueryState(KEY)?.status).toBe("success"));
      expect(featureLines()).toEqual(held);

      h.reads[READS.consent] = timeout();
      await act(async () => {
        await qc.refetchQueries({ queryKey: KEY });
        // React Query tells the page on a setTimeout(0) batch: let it run, so the page has seen the failure.
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(qc.getQueryState(KEY)?.status).toBe("error");
      expect(featureLines()).toEqual(held);
      expect(document.body.textContent).not.toContain(STATUS_CHECK_FAILED);
      expect(document.body.textContent).not.toContain("canceling statement");
    },
  );
});

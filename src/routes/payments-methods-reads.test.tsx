// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * The Methods tab on /payments when the read of the host's payment methods fails. A failed read used to show "No
 * payment methods yet" and was never tried again, so a host with saved methods saw none and could add the same one
 * again (adding is an insert, so a second copy). The read is now tried until it answers (src/lib/read-retry.ts), the
 * panel says it is loading or trying again meanwhile, and the empty state waits for an answer. A refresh after an add
 * stops those tries, so a slower one cannot put back the list from before. Rendered, with the stores stubbed.
 */
const VENMO = {
  id: "m-venmo",
  host_id: "host-1",
  payment_type: "venmo",
  label: "Venmo",
  username: "@host",
  payment_url: null,
  contact_info: null,
  instructions: null,
  is_enabled: true,
};
const CASHAPP = {
  ...VENMO,
  id: "m-cashapp",
  payment_type: "cashapp",
  label: "Cash App",
  username: "$host",
};

const env = vi.hoisted(() => ({
  user: { id: "host-1" } as { id: string } | null,
  navigate: vi.fn(),
  listMethods: vi.fn(),
  createMethod: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({ tab: "", verify: "", requests: "" }),
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/zod-adapter", () => ({
  zodValidator: (schema: unknown) => schema,
  fallback: (schema: unknown) => schema,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/sample-data", () => ({ GAMES: [] }));
vi.mock("@/lib/format", () => ({ formatGameWhen: () => "" }));
vi.mock("@/lib/managed-profile-names", () => ({ fetchProfileNameBits: vi.fn() }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/components/payments/UnpaidPlayersPanel", () => ({ UnpaidPlayersPanel: () => null }));
vi.mock("@/components/LegalNotice", () => ({ LegalNotice: () => null }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/payments", () => ({
  PAYMENT_TYPES: [
    { id: "venmo", name: "Venmo", emoji: "$", fields: { username: "Venmo username" } },
  ],
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo", fields: { username: "Venmo username" } }),
  listMyPaymentMethods: env.listMethods,
  createPaymentMethod: env.createMethod,
  updatePaymentMethod: vi.fn(),
  deletePaymentMethod: vi.fn(),
  listHostSubmissions: vi.fn(async () => []),
  reviewSubmission: vi.fn(),
  getSignedProofUrl: vi.fn(),
  listHostJoinRequests: vi.fn(async () => []),
  reviewJoinRequest: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { Route } = await import("@/routes/payments");
const { toast } = await import("sonner");
const { READ_RETRY_FIRST_MS, READ_RETRY_MAX_MS, READ_TRY_MAX_DEADLINE_MS } =
  await import("@/lib/read-retry");
const PaymentsHub = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const LOADING = "Loading your payment methods…";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const EMPTY = "No payment methods yet";

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const status = () => screen.queryByRole("status")?.textContent ?? null;

/** A read that answers only when the test says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  env.user = { id: "host-1" };
  env.navigate.mockReset();
  env.listMethods.mockReset();
  env.listMethods.mockResolvedValue([VENMO]);
  env.createMethod.mockReset();
  env.createMethod.mockResolvedValue(CASHAPP);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("payments: the Methods tab read", () => {
  it("says it is loading, not that there are no methods, while the read has not answered", async () => {
    env.listMethods.mockReturnValue(new Promise(() => {}));
    render(<PaymentsHub />);
    await advance(0);
    expect(status()).toBe(LOADING);
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("tries a failed read again, says so meanwhile, and shows the methods once it answers", async () => {
    env.listMethods
      .mockRejectedValueOnce(new Error("Sign in to see your payment methods."))
      .mockResolvedValueOnce([VENMO]);
    render(<PaymentsHub />);
    expect(screen.queryByText(EMPTY)).toBeNull();
    await advance(0);
    expect(status()).toBe(METHODS_RETRYING);
    expect(screen.queryByText(EMPTY)).toBeNull();
    // The status line says it; no toast on top.
    expect(toast.error).not.toHaveBeenCalled();
    await advance(READ_RETRY_FIRST_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(status()).toBeNull();
    expect(screen.getByText("@host")).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("shows the empty state once a read answers with no methods, and does not read again", async () => {
    env.listMethods.mockResolvedValue([]);
    render(<PaymentsHub />);
    await advance(0);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(status()).toBeNull();
    await advance(READ_RETRY_MAX_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
  });

  it("keeps the list a refresh after an add read when the first read answers later", async () => {
    const firstTry = deferred<(typeof VENMO)[]>();
    env.listMethods.mockReturnValueOnce(firstTry.promise).mockResolvedValueOnce([VENMO, CASHAPP]);
    render(<PaymentsHub />);
    await advance(0);
    expect(status()).toBe(LOADING);

    fireEvent.click(screen.getByRole("button", { name: "Add payment method" }));
    fireEvent.change(screen.getByPlaceholderText("Venmo username"), {
      target: { value: "$host" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save method" }));
    await advance(0);
    expect(env.createMethod).toHaveBeenCalledTimes(1);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(status()).toBeNull();
    expect(screen.getByText("$host")).toBeTruthy();

    // The refresh answered, so the first read's late answer (the list from before the add) is not shown, and that read
    // starts no more tries.
    await act(async () => {
      firstTry.resolve([VENMO]);
    });
    await advance(0);
    expect(screen.getByText("@host")).toBeTruthy();
    expect(screen.getByText("$host")).toBeTruthy();
    await advance(READ_TRY_MAX_DEADLINE_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(screen.getByText("$host")).toBeTruthy();
  });

  it("stops trying once the tab is closed", async () => {
    env.listMethods.mockRejectedValue(new Error("Failed to fetch"));
    const { unmount } = render(<PaymentsHub />);
    await advance(READ_RETRY_FIRST_MS * 3);
    const calls = env.listMethods.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    unmount();
    await advance(READ_RETRY_MAX_MS * 4);
    expect(env.listMethods).toHaveBeenCalledTimes(calls);
  });
});

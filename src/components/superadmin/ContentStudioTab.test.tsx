// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const DRAFT_ID = "22222222-2222-4222-8222-222222222222";

function overview(over: Record<string, unknown> = {}) {
  return {
    canApprove: true,
    settings: { discovery: true, aiDrafts: true, publishing: false, listingCreation: true },
    metaReady: false,
    sources: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        url: "https://m.facebook.com/x/posts/1",
        normalized_url: "https://facebook.com/x/posts/1",
        url_host: "facebook.com",
        platform: "facebook",
        source_kind: "post",
        status: "needs_details",
        opportunity: null,
        title: "Sunday run",
        summary: null,
        sport: "Basketball",
        city: null,
        location: null,
        event_starts_at: null,
        age_group: null,
        listing_kind: "pickup_game",
        org_name: null,
        details_verified: { title: "verified" },
        linked_subject_type: null,
        linked_subject_id: null,
        notes: null,
        created_at: "2026-10-21T10:00:00Z",
      },
    ],
    drafts: [
      {
        id: DRAFT_ID,
        source_id: "11111111-1111-4111-8111-111111111111",
        kind: "pickup_game",
        message: "Pickup run Sunday!",
        link_url: null,
        hashtags: ["BallaCity"],
        facts: [{ claim: "Sunday", status: "suggested" }],
        source_attribution: "Source: https://m.facebook.com/x/posts/1",
        ai_generated: true,
        status: "in_review",
        version: 3,
        approval_id: null,
        rejection_reason: null,
        updated_at: "2026-10-21T10:00:00Z",
      },
    ],
    attempts: [],
    pages: [],
    ...over,
  };
}

const load = vi.fn(async () => overview());
const approve = vi.fn(async (_: unknown) => ({ approvalId: "a1" }));
const submit = vi.fn(async (_: unknown) => ({ source: overview().sources[0], duplicate: true }));
const publish = vi.fn(async (_: unknown): Promise<unknown> => ({ status: "pending" }));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/content-studio.functions", () => ({
  studioOverview: () => load(),
  approveStudioDraft: (a: unknown) => approve(a),
  submitStudioSource: (a: unknown) => submit(a),
  createStudioDraft: vi.fn(),
  disconnectMetaPage: vi.fn(),
  generateStudioDraftWithAi: vi.fn(),
  linkStudioSourceToListing: vi.fn(),
  publishStudioDraft: (a: unknown) => publish(a),
  rejectStudioDraft: vi.fn(),
  setStudioDestinationPage: vi.fn(),
  startMetaConnect: vi.fn(),
  updateStudioDraft: vi.fn(),
  updateStudioSettings: vi.fn(),
  updateStudioSource: vi.fn(),
}));
vi.mock("@/lib/listings.functions", () => ({ createUnclaimedListing: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import { ContentStudioTab } from "./ContentStudioTab";

const KEY = ["content-studio"];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // clearAllMocks keeps queued Once values, so a test that stops early would leak them into the next one.
  load.mockReset();
  load.mockImplementation(async () => overview());
  publish.mockReset();
  onlineManager.setOnline(true);
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ContentStudioTab />
    </QueryClientProvider>,
  );
  return qc;
}

async function openDraft() {
  fireEvent.mouseDown(await screen.findByRole("tab", { name: /Drafts/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  return screen.findByRole("dialog");
}

describe("ContentStudioTab", () => {
  it("lists sources with their verification state and says links are never read", async () => {
    renderTab();
    expect(await screen.findByText("Sunday run")).toBeTruthy();
    expect(screen.getByText("Needs details")).toBeTruthy();
    expect(screen.getByText("1/3 details verified")).toBeTruthy();
    expect(screen.getByText(/never reads, copies or republishes the post/)).toBeTruthy();
    // Meta numbers are labelled unavailable, never estimated.
    expect(screen.getByText(/those numbers are unavailable rather than/)).toBeTruthy();
  });

  it("reports a duplicate submission instead of creating a second record", async () => {
    renderTab();
    fireEvent.change(await screen.findByLabelText("Source link"), {
      target: { value: "https://www.facebook.com/x/posts/1?fbclid=1" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  });

  it("will not approve without a destination Page", async () => {
    renderTab();
    const dialog = await openDraft();
    expect(within(dialog).getByText(/Set a destination Page/)).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "Approve v3" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("needs an explicit acknowledgement to approve unverified facts, and approves the version shown", async () => {
    load.mockImplementation(async () =>
      overview({
        pages: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            page_id: "123",
            page_name: "BallaCity",
            is_destination: true,
            status: "active",
            granted_scopes: [],
            last_error: null,
            connected_at: "2026-10-21T10:00:00Z",
          },
        ],
      }),
    );
    renderTab();
    const dialog = await openDraft();
    const approveBtn = within(dialog).getByRole("button", {
      name: "Approve v3",
    }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    expect(approveBtn.disabled).toBe(false);
    fireEvent.click(approveBtn);
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    expect(approve.mock.calls[0][0]).toEqual({
      data: { id: DRAFT_ID, version: 3, acknowledgeUnverified: true },
    });
  });

  it("hides approval from staff who are not superadmins", async () => {
    load.mockImplementation(async () => overview({ canApprove: false }));
    renderTab();
    const dialog = await openDraft();
    expect(within(dialog).queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("explains that publishing is unavailable without the Meta app", async () => {
    renderTab();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: /Page & settings/ }));
    expect(await screen.findByText(/approved through Meta App Review/)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Publishing" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: /Connect Facebook/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

/**
 * A failed read says so in the compact error with "Try again". A read still waiting (even offline) shows Loading, and a
 * failed refresh after a save or a refocus keeps the studio, and an open dialog with its typed text, on screen.
 */
describe("ContentStudioTab when its read fails or waits", () => {
  it("shows an error with Try again when the read fails", async () => {
    load.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load Content Studio.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("Something went wrong");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("boom");
    expect(screen.queryByText("Loading Content Studio…")).toBeNull();
    expect(screen.queryByText("Sunday run")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the studio", async () => {
    let resolve!: (v: ReturnType<typeof overview>) => void;
    load
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading Content Studio…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(overview());
    expect(await screen.findByText("Sunday run")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an error, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderTab();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByText("Loading Content Studio…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Something went wrong")).toBeNull();
  });

  it("keeps the studio and an open draft with its typed text, with no alert, when a later refresh fails", async () => {
    const qc = renderTab();
    const dialog = await openDraft();
    fireEvent.change(within(dialog).getByLabelText("Message"), {
      target: { value: "Pickup run Sunday at 10!" },
    });
    load.mockRejectedValueOnce(new Error("boom"));
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(dialog.isConnected).toBe(true);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("button", { name: "Approve v3" })).toBeTruthy();
    expect((within(dialog).getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
      "Pickup run Sunday at 10!",
    );
    // The open dialog hides the rest of the page from the accessibility tree, so look there too.
    const drafts = screen.getByRole("tab", { name: /Drafts/, hidden: true });
    expect(drafts.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Drafts awaiting approval")).toBeTruthy();
    expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });
});

/**
 * A publish whose server could not read the Page connection (READ_FAILED) is a failed answer like the others: the studio
 * shows the fixed sentence for its code and sends the next publish with a new key, so it is a new attempt rather than a
 * replay of the finished one. The attempts list shows that sentence as the attempt's reason, never under "Facebook's
 * details", which is for Facebook's own text.
 */
describe("ContentStudioTab publishing after READ_FAILED", () => {
  const PAGE = {
    id: "33333333-3333-4333-8333-333333333333",
    page_id: "123",
    page_name: "BallaCity",
    is_destination: true,
    status: "active",
    granted_scopes: [],
    last_error: null,
    connected_at: "2026-10-21T10:00:00Z",
  };
  const ready = (status: string, over: Record<string, unknown> = {}) => {
    const base = overview();
    return overview({
      settings: { ...base.settings, publishing: true },
      metaReady: true,
      pages: [PAGE],
      drafts: [{ ...base.drafts[0], status, approval_id: "a1" }],
      ...over,
    });
  };
  const READ_FAILED = {
    status: "failed",
    code: "READ_FAILED",
    message: "Couldn't load the Page connection.",
  };
  const keyOf = (call: unknown[]) =>
    (call[0] as { data: { idempotencyKey: string } }).data.idempotencyKey;
  async function openApprovedDraft() {
    fireEvent.mouseDown(await screen.findByRole("tab", { name: /Drafts/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Approved \(/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    return screen.findByRole("dialog");
  }

  it("shows the fixed sentence and sends the next publish with a new key", async () => {
    // The failed attempt leaves the draft failed, which the studio reads again after the answer.
    let status = "approved";
    load.mockImplementation(async () => ready(status));
    publish
      .mockImplementationOnce(async () => {
        status = "failed";
        return READ_FAILED;
      })
      .mockResolvedValueOnce({ status: "published", postId: "1_2" });
    renderTab();
    const dialog = await openApprovedDraft();
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish now" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't load the Page connection. (READ_FAILED)"),
    );
    const again = await within(dialog).findByRole("button", { name: "Retry publish" });
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Posted to the Page."));
    expect(publish).toHaveBeenCalledTimes(2);
    expect((publish.mock.calls[1][0] as { data: { id: string } }).data.id).toBe(DRAFT_ID);
    expect(keyOf(publish.mock.calls[1])).not.toBe(keyOf(publish.mock.calls[0]));
  });

  it("lists a READ_FAILED attempt by its sentence, with no Facebook's details; Facebook's own text stays there", async () => {
    const attempt = (over: Record<string, unknown>) => ({
      draft_id: DRAFT_ID,
      status: "failed",
      external_post_id: null,
      destination_page_id: "123",
      started_at: "2026-10-21T10:00:00Z",
      finished_at: "2026-10-21T10:00:01Z",
      ...over,
    });
    load.mockImplementation(async () =>
      ready("failed", {
        attempts: [
          attempt({
            id: "at-1",
            error_code: "READ_FAILED",
            error_message: "Couldn't load the Page connection.",
          }),
          attempt({ id: "at-2", error_code: "GRAPH_ERROR", error_message: "(#100) Bad parameter" }),
        ],
      }),
    );
    renderTab();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Published" }));
    const reason = await screen.findByText("Couldn't load the Page connection. (READ_FAILED)");
    expect(reason.closest("li")?.querySelector("details")).toBeNull();
    expect(
      screen.getAllByText("Couldn't load the Page connection.", { exact: false }),
    ).toHaveLength(1);
    expect(screen.getAllByText("Facebook's details")).toHaveLength(1);
    const graph = screen.getByText("(#100) Bad parameter");
    expect(graph.closest("details")?.textContent).toContain("Facebook's details");
  });
});

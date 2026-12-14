// @vitest-environment jsdom
/**
 * The claims queue, unclaimed listings and featured gyms. A failed read says so and offers "Try again"; it never reads
 * as "No claims waiting…", "Nothing unclaimed yet." or "No gyms found.", and no Feature button is drawn from it. A
 * read paused offline shows Loading. Rows already on screen stay when a later refresh fails. A review that stopped on a
 * failed read tells the moderator nothing changed, never the raw text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const loadClaims = vi.fn();
const loadUnclaimed = vi.fn();
const loadFeaturable = vi.fn();
const setFeatured = vi.fn();
const review = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/listings.functions", () => ({
  listPendingClaims: (a: unknown) => loadClaims(a),
  listUnclaimedListings: (a: unknown) => loadUnclaimed(a),
  listFeaturableOrgs: (a: unknown) => loadFeaturable(a),
  reviewClaim: (a: unknown) => review(a),
  setOrgFeatured: (a: unknown) => setFeatured(a),
  createUnclaimedListing: vi.fn(),
}));
// @/lib/listings imports these for its member hooks; the panel only uses its error sentences.
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { ListingsClaimsPanel } from "./ListingsClaimsPanel";

const NO_CLAIMS = "No claims waiting. Claims filed on unclaimed listings show up here.";
const TEMPORARY = "It's usually temporary — try again in a moment.";

const claim = () => ({
  id: "c1",
  subjectType: "team",
  subjectId: "t1",
  subjectName: "Hawks",
  userId: "u1",
  claimantName: "Sam",
  message: null,
  evidenceUrl: null,
  createdAt: "2026-12-01T10:00:00Z",
  status: "pending",
  relationship: "coach",
  attestedAt: "2026-12-01T10:00:00Z",
  infoRequest: null,
  competingClaims: 0,
});

const unclaimed = () => ({
  subjectType: "gym",
  id: "g1",
  name: "Eastside Courts",
  handle: "eastside",
  city: "Austin",
  listedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  pendingClaims: 0,
});

const featurable = () => ({
  max: 6,
  featuredCount: 2,
  orgs: [{ id: "o1", name: "Westside Gym", handle: "westside", city: null, featuredAt: null }],
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ListingsClaimsPanel />
    </QueryClientProvider>,
  );
  return qc;
}

const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }));

/** The one alert on screen: the title, the generic description, a Try again button and no raw text. */
async function expectReadFailed(title: string) {
  const alert = await screen.findByRole("alert");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(alert.textContent).toContain(title);
  expect(alert.textContent).toContain(TEMPORARY);
  expect(alert.textContent).not.toContain("boom");
  expect(alert.className).toContain("py-5");
  expect(alert.className).not.toContain("py-10");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(screen.queryByText("Loading…")).toBeNull();
}

/** Lets a paused query settle: React Query tells the panel on a later task. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

/** Refetches `queryKey` with the next read failing, inside act (React Query tells the panel on a later task). */
const failedRefresh = (qc: QueryClient, queryKey: unknown[]) =>
  act(async () => {
    await qc.refetchQueries({ queryKey });
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  loadClaims.mockReset();
  loadUnclaimed.mockReset();
  loadFeaturable.mockReset();
  setFeatured.mockReset();
  review.mockReset();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  loadClaims.mockResolvedValue([]);
  loadUnclaimed.mockResolvedValue([]);
  loadFeaturable.mockResolvedValue({ max: 6, featuredCount: 0, orgs: [] });
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("ListingsClaimsPanel: claims", () => {
  it("shows an error with Try again when the read fails, not an empty queue", async () => {
    loadClaims.mockRejectedValue(new Error("boom"));
    renderPanel();
    await expectReadFailed("Couldn't load the claims.");
    expect(screen.queryByText(NO_CLAIMS)).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the claim", async () => {
    let resolve!: (v: unknown) => void;
    loadClaims
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve([claim()]);
    expect(await screen.findByText("Hawks")).toBeTruthy();
    expect(screen.getByText("Sam wants to manage this team")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadClaims).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an empty queue, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderPanel();
    await settle();
    expect(qc.getQueryState(["listing-claims-queue"])?.fetchStatus).toBe("paused");
    expect(loadClaims).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(NO_CLAIMS)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the claim and its Approve button, with no alert, when a later refresh fails", async () => {
    loadClaims.mockResolvedValueOnce([claim()]).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("Hawks")).toBeTruthy();
    await failedRefresh(qc, ["listing-claims-queue"]);
    expect(loadClaims).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["listing-claims-queue"])?.status).toBe("error");
    expect(screen.getByText("Hawks")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [
      "the words of a review that stopped on a failed read",
      "Couldn't load the claim. Nothing was changed. Please try again.",
      "Couldn't load the claim. Nothing was changed. Please try again.",
    ],
    [
      "a generic sentence for raw text",
      "socket: boom internal",
      "Something went wrong. Please try again.",
    ],
  ])("shows %s when a review fails", async (_what, thrown, shown) => {
    loadClaims.mockResolvedValue([claim()]);
    review.mockRejectedValue(new Error(thrown));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    fireEvent.change(screen.getByPlaceholderText("Why are you doing this?"), {
      target: { value: "Not the coach" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Deny claim" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(shown));
    expect(review).toHaveBeenCalledWith({
      data: { claimId: "c1", action: "deny", reason: "Not the coach" },
    });
    expect(vi.mocked(toast.error).mock.calls.flat().join(" ")).not.toContain("boom");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says no claims are waiting when the read answers with none", async () => {
    renderPanel();
    expect(await screen.findByText(NO_CLAIMS)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ListingsClaimsPanel: unclaimed", () => {
  it("shows an error with Try again when the read fails, not an empty list", async () => {
    loadUnclaimed.mockRejectedValue(new Error("boom"));
    renderPanel();
    openTab("Unclaimed");
    await expectReadFailed("Couldn't load unclaimed listings.");
    expect(screen.queryByText("Nothing unclaimed yet.")).toBeNull();
  });

  it("reads again on Try again, then shows the listing", async () => {
    loadUnclaimed.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce([unclaimed()]);
    renderPanel();
    openTab("Unclaimed");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Eastside Courts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadUnclaimed).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an empty list, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    renderPanel();
    openTab("Unclaimed");
    await settle();
    expect(loadUnclaimed).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Nothing unclaimed yet.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the listing, with no alert, when a later refresh fails", async () => {
    loadUnclaimed.mockResolvedValueOnce([unclaimed()]).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    openTab("Unclaimed");
    expect(await screen.findByText("Eastside Courts")).toBeTruthy();
    await failedRefresh(qc, ["unclaimed-listings"]);
    expect(loadUnclaimed).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Eastside Courts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nothing is unclaimed when the read answers with none", async () => {
    renderPanel();
    openTab("Unclaimed");
    expect(await screen.findByText("Nothing unclaimed yet.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ListingsClaimsPanel: featured", () => {
  it("shows an error with Try again when the read fails: no empty list, count or Feature button", async () => {
    loadFeaturable.mockRejectedValue(new Error("boom"));
    renderPanel();
    openTab("Featured");
    await expectReadFailed("Couldn't load gyms.");
    expect(screen.queryByText("No gyms found.")).toBeNull();
    expect(screen.queryByText(/of 6 featured/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Feature/ })).toBeNull();
  });

  it("reads again on Try again, then shows the gym with its Feature button", async () => {
    loadFeaturable.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(featurable());
    renderPanel();
    openTab("Featured");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Westside Gym")).toBeTruthy();
    expect(screen.getByText(/2 of 6 featured\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Feature" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows Loading, with no Feature button, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    renderPanel();
    openTab("Featured");
    await settle();
    expect(loadFeaturable).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("No gyms found.")).toBeNull();
    expect(screen.queryByText(/of 6 featured/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Feature/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the gyms and the Feature button, with no alert, when a later refresh fails", async () => {
    loadFeaturable.mockResolvedValueOnce(featurable()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    openTab("Featured");
    expect(await screen.findByText("Westside Gym")).toBeTruthy();
    await failedRefresh(qc, ["featurable-orgs"]);
    expect(loadFeaturable).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Westside Gym")).toBeTruthy();
    expect(screen.getByText(/2 of 6 featured\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Feature" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says no gyms were found when the read answers with none", async () => {
    renderPanel();
    openTab("Featured");
    expect(await screen.findByText("No gyms found.")).toBeTruthy();
    expect(screen.getByText(/0 of 6 featured\./)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

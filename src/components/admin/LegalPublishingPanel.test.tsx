// @vitest-environment jsdom
/**
 * The legal documents list. A failed read says so and offers "Try again"; it never reads as "No published version…"
 * next to a live "Create draft" button, which would invite a replacement written from scratch. A read paused offline
 * shows "Loading documents…". The staff sentence about the fallback copy is shown, word for word, only from an answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const listDocs = vi.fn();
const deleteDraft = vi.fn();
const publishDoc = vi.fn();
const unpublishDoc = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/lib/legal-documents.functions", () => ({
  adminListLegalDocuments: (a: unknown) => listDocs(a),
  adminCreateLegalDraft: vi.fn(),
  adminDeleteLegalDraft: (a: unknown) => deleteDraft(a),
  adminLegalReacceptancePending: vi.fn(),
  adminPublishLegalDocument: (a: unknown) => publishDoc(a),
  adminUnpublishLegalDocument: (a: unknown) => unpublishDoc(a),
  LEGAL_VERSION_GONE: "This version no longer exists.",
  LEGAL_DRAFT_GONE: "This draft was already published or deleted.",
  LEGAL_NOT_LIVE: "This version is no longer live.",
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { LegalPublishingPanel } from "./LegalPublishingPanel";

const FALLBACK =
  "No published version. Users see the built-in fallback copy until you publish one.";
const KEY = ["admin-legal-documents"];

const liveTerms = () => ({
  id: "d1",
  document_type: "terms",
  title: "Terms of Service",
  version: "2026-11-01",
  content: "## Terms\n\nBody.",
  summary: "",
  requires_reacceptance: false,
  effective_date: "2026-11-01",
  published: true,
  published_at: "2026-11-01T00:00:00Z",
  archived_at: null,
  created_by: null,
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <LegalPublishingPanel embedded />
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  listDocs.mockReset();
  deleteDraft.mockReset();
  publishDoc.mockReset();
  unpublishDoc.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("LegalPublishingPanel", () => {
  it("shows an error with Try again when the read fails: no fallback sentence, no Create draft", async () => {
    listDocs.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load the legal documents.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    expect(screen.queryByRole("button", { name: "Create draft" })).toBeNull();
    expect(screen.queryByText("Loading documents…")).toBeNull();
  });

  it("shows Loading documents…, and nothing to act on, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderPanel();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(listDocs).not.toHaveBeenCalled();
    expect(screen.getByText("Loading documents…")).toBeTruthy();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    expect(screen.queryByRole("button", { name: "Create draft" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the fallback sentence, word for word, and Create draft when the read answers with none", async () => {
    listDocs.mockResolvedValue([]);
    renderPanel();
    const sentence = await screen.findByText(FALLBACK);
    expect(sentence.textContent?.trim()).toBe(FALLBACK);
    expect(screen.getByRole("button", { name: "Create draft" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads again on Try again, showing Loading documents… meanwhile, then the answer", async () => {
    let resolve!: (v: unknown) => void;
    listDocs
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading documents…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    resolve([]);
    expect(await screen.findByText(FALLBACK)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create draft" })).toBeTruthy();
    expect(listDocs).toHaveBeenCalledTimes(2);
  });

  it("keeps the current version, with no alert, when a later refresh fails", async () => {
    listDocs.mockResolvedValueOnce([liveTerms()]).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("Current version")).toBeTruthy();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listDocs).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("Current version")).toBeTruthy();
    expect(screen.getByText("v2026-11-01")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New version from this" })).toBeTruthy();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("LegalPublishingPanel draft delete", () => {
  const draftTerms = () => ({
    ...liveTerms(),
    id: "d2",
    version: "2026-12-01",
    published: false,
    published_at: null,
  });
  const clickDelete = async () => {
    listDocs.mockResolvedValue([liveTerms(), draftTerms()]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  };

  it("says a draft another admin published or deleted first was, never 'Draft deleted' (finding F6)", async () => {
    deleteDraft.mockRejectedValueOnce(new Error("This draft was already published or deleted."));
    await clickDelete();
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This draft was already published or deleted."),
    );
    expect(deleteDraft).toHaveBeenCalledWith({ data: { id: "d2" } });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows any other failure in plain words, never the database's text", async () => {
    deleteDraft.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    await clickDelete();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't delete this draft."));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says Draft deleted when the delete worked, as before", async () => {
    deleteDraft.mockResolvedValueOnce({ ok: true });
    await clickDelete();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Draft deleted"));
    expect(toast.error).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
  });
});

describe("LegalPublishingPanel reads the list again after a refusal", () => {
  const draftTerms = () => ({
    ...liveTerms(),
    id: "d2",
    version: "2026-12-01",
    published: false,
    published_at: null,
  });
  const liveGuidelines = () => ({
    ...liveTerms(),
    id: "g1",
    document_type: "community_guidelines",
    title: "Community Guidelines",
  });

  it("drops a draft that was already published or deleted, after the delete is refused", async () => {
    listDocs
      .mockResolvedValueOnce([liveTerms(), draftTerms()])
      .mockResolvedValueOnce([liveTerms()]);
    deleteDraft.mockRejectedValueOnce(new Error("This draft was already published or deleted."));
    renderPanel();
    expect(await screen.findByText("Drafts")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This draft was already published or deleted."),
    );
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.queryByText("Drafts")).toBeNull());
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByText("Current version")).toBeTruthy();
  });

  it("drops a version that no longer exists, after the publish is refused", async () => {
    listDocs
      .mockResolvedValueOnce([liveTerms(), draftTerms()])
      .mockResolvedValueOnce([liveTerms()]);
    publishDoc.mockRejectedValueOnce(new Error("This version no longer exists."));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish version" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This version no longer exists."),
    );
    expect(publishDoc).toHaveBeenCalledWith({ data: { id: "d2" } });
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.queryByText("Drafts")).toBeNull());
    // The dialog closes too, instead of staying open on a version that is gone.
    await vi.waitFor(() => expect(screen.queryByText("Publish this version?")).toBeNull());
    expect(screen.queryByRole("button", { name: "Publish version" })).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("closes the dialog when the publish is refused for a draft already published or deleted", async () => {
    listDocs
      .mockResolvedValueOnce([liveTerms(), draftTerms()])
      .mockResolvedValueOnce([liveTerms()]);
    publishDoc.mockRejectedValueOnce(new Error("This draft was already published or deleted."));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Publish this version?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Publish version" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This draft was already published or deleted."),
    );
    await vi.waitFor(() => expect(screen.queryByText("Publish this version?")).toBeNull());
    expect(screen.queryByRole("button", { name: "Publish version" })).toBeNull();
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("keeps the dialog open, to try again, when the publish fails for any other reason", async () => {
    listDocs.mockResolvedValue([liveTerms(), draftTerms()]);
    publishDoc.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish version" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't publish this legal document."),
    );
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Publish this version?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Publish version" })).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows what is live now, after the unpublish is refused for a version that no longer exists", async () => {
    listDocs.mockResolvedValueOnce([liveGuidelines()]).mockResolvedValueOnce([]);
    unpublishDoc.mockRejectedValueOnce(new Error("This version no longer exists."));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Community Guidelines" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unpublish" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This version no longer exists."),
    );
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(FALLBACK)).toBeTruthy();
    expect(screen.queryByText("Current version")).toBeNull();
    expect(screen.queryByRole("button", { name: "Unpublish" })).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says a version another admin unpublished first is no longer live, then shows what is live now", async () => {
    listDocs.mockResolvedValueOnce([liveGuidelines()]).mockResolvedValueOnce([]);
    unpublishDoc.mockRejectedValueOnce(new Error("This version is no longer live."));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Community Guidelines" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unpublish" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This version is no longer live."),
    );
    await vi.waitFor(() => expect(listDocs).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(FALLBACK)).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

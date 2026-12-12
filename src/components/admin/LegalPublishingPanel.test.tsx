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

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/lib/legal-documents.functions", () => ({
  adminListLegalDocuments: (a: unknown) => listDocs(a),
  adminCreateLegalDraft: vi.fn(),
  adminDeleteLegalDraft: vi.fn(),
  adminLegalReacceptancePending: vi.fn(),
  adminPublishLegalDocument: vi.fn(),
  adminUnpublishLegalDocument: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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

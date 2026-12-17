// @vitest-environment jsdom
/**
 * Removing an image can also suspend the uploader. The image is gone before the suspension is tried, so a failed
 * suspension comes back as suspendedOwner: false instead of an error; the tab must then warn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  review: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin-images.functions", () => ({
  superadminListImages: async () => ({
    total: 1,
    images: [
      {
        bucket: "avatars",
        path: "u1/face.png",
        url: null,
        size: 2048,
        mimetype: "image/png",
        createdAt: "2026-12-01T10:00:00Z",
        status: "pending",
        reason: null,
        ownerId: "u1",
        owner: { display_name: "Sam Example" },
      },
    ],
  }),
  superadminImageStats: async () => ({ pending: 1, quarantined: 0, kept: 0, removed: 0 }),
  superadminReviewImage: (a: unknown) => h.review(a),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { ImagesTab } from "./ImagesTab";

const WARNING = "Image removed, but the uploader could not be suspended.";

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ImagesTab />
    </QueryClientProvider>,
  );
}

async function removeImage({ suspendOwner }: { suspendOwner: boolean }) {
  await screen.findByText("u1/face.png");
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove this image?" });
  if (suspendOwner) fireEvent.click(within(dialog).getByRole("checkbox"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove image" }));
}

afterEach(cleanup);
beforeEach(() => {
  h.toast.success.mockReset();
  h.toast.error.mockReset();
  h.toast.warning.mockReset();
  h.review.mockReset();
});

describe("ImagesTab remove", () => {
  it("warns when the uploader could not be suspended", async () => {
    h.review.mockResolvedValue({
      ok: true,
      status: "removed",
      removedRefs: 1,
      suspendedOwner: false,
    });
    renderTab();
    await removeImage({ suspendOwner: true });
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expect(h.toast.warning).toHaveBeenCalledWith(WARNING);
    expect(h.toast.success).toHaveBeenCalledWith("Image removed · 1 reference(s) cleared");
    expect(h.review).toHaveBeenCalledWith({
      data: {
        bucket: "avatars",
        path: "u1/face.png",
        action: "remove",
        reason: undefined,
        suspendOwner: true,
      },
    });
  });

  it("does not warn when the uploader was suspended", async () => {
    h.review.mockResolvedValue({
      ok: true,
      status: "removed",
      removedRefs: 0,
      suspendedOwner: true,
    });
    renderTab();
    await removeImage({ suspendOwner: true });
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Image removed"));
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it("does not warn when no suspension was asked for", async () => {
    h.review.mockResolvedValue({
      ok: true,
      status: "removed",
      removedRefs: 0,
      suspendedOwner: false,
    });
    renderTab();
    await removeImage({ suspendOwner: false });
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Image removed"));
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it("says why when the server knows: no uploader recorded (G3b)", async () => {
    h.review.mockResolvedValue({
      ok: true,
      status: "removed",
      removedRefs: 0,
      suspendedOwner: false,
      uploaderNotFound: true,
    });
    renderTab();
    await removeImage({ suspendOwner: true });
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expect(h.toast.warning).toHaveBeenCalledWith(
      "No uploader is recorded for this image, so nobody was suspended.",
    );
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("says why when the server knows: the suspension failed for a known uploader (G3b)", async () => {
    h.review.mockResolvedValue({
      ok: true,
      status: "removed",
      removedRefs: 0,
      suspendedOwner: false,
      suspendFailed: true,
    });
    renderTab();
    await removeImage({ suspendOwner: true });
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledTimes(1));
    expect(h.toast.error).toHaveBeenCalledWith(
      "The image was removed, but suspending the uploader failed. Suspend them from the Users tab.",
    );
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it("shows the fallback words, not the server's, when the removal fails", async () => {
    h.review.mockRejectedValue(new Error("Couldn't look up the uploader. Nothing was removed."));
    renderTab();
    await removeImage({ suspendOwner: true });
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledTimes(1));
    expect(h.toast.error).toHaveBeenCalledWith("That action failed.");
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.warning).not.toHaveBeenCalled();
  });
});

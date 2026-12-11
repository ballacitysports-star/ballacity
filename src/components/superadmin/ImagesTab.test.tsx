// @vitest-environment jsdom
/**
 * The Images tab is a review queue. A failed read says so and offers "Try again"; it never reads as "0 images" and
 * "Nothing to review here.". Images already on screen stay when a later refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listImages = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin-images.functions", () => ({
  superadminListImages: (a: unknown) => listImages(a),
  superadminImageStats: async () => ({ pending: 1, quarantined: 0, kept: 0, removed: 0 }),
  superadminReviewImage: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ImagesTab } from "./ImagesTab";

const IMAGES_KEY = ["sa-images", "pending", [], "", 0];

const answer = () => ({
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
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ImagesTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  listImages.mockReset();
});

describe("ImagesTab", () => {
  it("shows an error with Try again when the read fails, not an empty queue", async () => {
    listImages.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load uploads.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Nothing to review here.")).toBeNull();
    expect(screen.queryByText(/0 images/)).toBeNull();
    expect(screen.queryByText("Loading uploads…")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the images", async () => {
    let resolve!: (v: unknown) => void;
    listImages
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Loading uploads…/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Nothing to review here.")).toBeNull();
    resolve(answer());
    expect(await screen.findByText("u1/face.png")).toBeTruthy();
    expect(screen.getByText(/1 image · all image buckets/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listImages).toHaveBeenCalledTimes(2);
  });

  it("says Nothing to review here. when the read answers with none", async () => {
    listImages.mockResolvedValue({ total: 0, images: [] });
    renderTab();
    expect(await screen.findByText("Nothing to review here.")).toBeTruthy();
    expect(screen.getByText(/0 images/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the images on screen, with no alert, when a later refresh fails", async () => {
    listImages.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("u1/face.png")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["sa-images"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listImages).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(IMAGES_KEY)?.status).toBe("error");
    expect(screen.getByText("u1/face.png")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

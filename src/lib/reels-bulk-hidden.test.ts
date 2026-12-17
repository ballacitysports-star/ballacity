import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The Profile tab's bulk Hide / Show (setSelectedReelsHidden). A bulk Show can show some of the reels and then be
 * refused for another held meanwhile, so after any failure the list is reloaded before the error is passed on.
 */
const server = vi.hoisted(() => ({ setReelsHidden: vi.fn() }));
vi.mock("@/lib/reels.functions", () => ({
  setReelsHidden: (...a: unknown[]) => server.setReelsHidden(...a),
}));

import { setSelectedReelsHidden } from "./reels-bulk-hidden";
import { FEATURE_ERROR_MESSAGES, userErrorMessage } from "./user-error";

/** What the profile's bulk menu shows for an error (runBulk in _tabs.profile.tsx). */
const BULK_FAILED = "Couldn't update the selected reels. Please try again.";

afterEach(() => {
  vi.clearAllMocks();
});

describe("setSelectedReelsHidden", () => {
  it("reloads the list when a bulk show is refused part way, and passes the refusal on", async () => {
    const refusal = new Error(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    server.setReelsHidden.mockRejectedValueOnce(refusal);
    const onChanged = vi.fn();

    const err = await setSelectedReelsHidden(["r1", "r2"], false, onChanged).catch((e) => e);
    expect(err).toBe(refusal);
    expect(userErrorMessage(err, BULK_FAILED)).toBe(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(server.setReelsHidden).toHaveBeenCalledWith({
      data: { reelIds: ["r1", "r2"], hidden: false },
    });
  });

  it("reloads the list after a failed hide too", async () => {
    server.setReelsHidden.mockRejectedValueOnce(new Error("Failed to fetch"));
    const onChanged = vi.fn();

    await expect(setSelectedReelsHidden(["r1"], true, onChanged)).rejects.toThrow(
      "Failed to fetch",
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("negative control: a success leaves the reload to the caller", async () => {
    server.setReelsHidden.mockResolvedValueOnce({ updated: 2, hidden: false });
    const onChanged = vi.fn();

    await expect(setSelectedReelsHidden(["r1", "r2"], false, onChanged)).resolves.toBeUndefined();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

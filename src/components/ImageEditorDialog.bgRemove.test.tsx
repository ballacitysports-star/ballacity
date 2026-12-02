// @vitest-environment jsdom
/**
 * Background removal sends the editor's picture to the AI provider. On the fallback path for browsers without
 * createImageBitmap the picture is the original file, so when it could not be stripped the editor refuses with the
 * G3 sentence instead of sending it; the server's own refusal shows as it is too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BG_REMOVE_METADATA_REFUSAL, METADATA_IMAGE_REFUSAL } from "@/lib/image-upload-errors";

const ORIGINAL = "data:image/jpeg;base64,T1JJR0lOQUw=";

const h = vi.hoisted(() => ({
  metadataFree: true,
  removeBackground: vi.fn(async (_arg: { data: { dataUrl: string } }) => ({
    dataUrl: "data:image/png;base64,Q1VU",
  })),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: h.toastError, success: h.toastSuccess } }));
vi.mock("@/lib/bg-remove.functions", () => ({ removeBackground: h.removeBackground }));
vi.mock("@/lib/image-orientation", () => ({
  loadNormalizedDataUrl: async () => ORIGINAL,
  loadNormalizedSource: async () => ({ dataUrl: ORIGINAL, metadataFree: h.metadataFree }),
}));

import { ImageEditorDialog } from "./ImageEditorDialog";

/** jsdom never decodes pictures, so fire onload as soon as a source is set. */
class LoadingImage {
  style: Record<string, string> = {};
  width = 100;
  height = 100;
  naturalWidth = 100;
  naturalHeight = 100;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private _src = "";
  get src() {
    return this._src;
  }
  set src(v: string) {
    this._src = v;
    queueMicrotask(() => this.onload?.());
  }
}

beforeEach(() => {
  h.metadataFree = true;
  h.removeBackground.mockClear();
  h.toastError.mockClear();
  h.toastSuccess.mockClear();
  vi.stubGlobal("Image", LoadingImage);
  vi.stubGlobal(
    "matchMedia",
    () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as never,
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openBackgroundTab() {
  render(
    <ImageEditorDialog
      open
      file={new File([new Uint8Array([1, 2, 3])], "photo.jpg", { type: "image/jpeg" })}
      aspect={1}
      outputMaxSize={512}
      allowBgRemoval
      onCancel={() => {}}
      onConfirm={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Background$/ }));
  const btn = await screen.findByRole("button", { name: /Remove background/ });
  await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
  return btn;
}

describe("ImageEditorDialog background removal", () => {
  it("refuses a picture that could not be stripped and sends nothing", async () => {
    h.metadataFree = false;
    fireEvent.click(await openBackgroundTab());
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(BG_REMOVE_METADATA_REFUSAL));
    expect(h.removeBackground).not.toHaveBeenCalled();
  });

  it("sends a stripped picture", async () => {
    fireEvent.click(await openBackgroundTab());
    await waitFor(() => expect(h.removeBackground).toHaveBeenCalledTimes(1));
    expect(h.removeBackground.mock.calls[0]![0]).toEqual({ data: { dataUrl: ORIGINAL } });
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Background removed"));
  });

  it("can remove the background again from the AI result", async () => {
    const btn = await openBackgroundTab();
    fireEvent.click(btn);
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Remove background again/ }));
    await waitFor(() => expect(h.removeBackground).toHaveBeenCalledTimes(2));
    expect(h.removeBackground.mock.calls[1]![0]).toEqual({
      data: { dataUrl: "data:image/png;base64,Q1VU" },
    });
  });

  it("shows the server's metadata refusal as it is", async () => {
    h.removeBackground.mockRejectedValueOnce(new Error(METADATA_IMAGE_REFUSAL));
    fireEvent.click(await openBackgroundTab());
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(BG_REMOVE_METADATA_REFUSAL));
  });
});

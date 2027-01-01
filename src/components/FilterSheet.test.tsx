// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FilterSheet } from "./FilterSheet";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

afterEach(cleanup);

it("Escape closes the sheet", () => {
  const close = vi.fn();
  render(
    <FilterSheet open onClose={close}>
      <button>Inside</button>
    </FilterSheet>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: "Escape" });
  expect(close).toHaveBeenCalledTimes(1);
});

it("Escape in a dialog opened from the sheet closes the dialog alone", () => {
  const close = vi.fn();
  const closeDialog = vi.fn();
  render(
    <FilterSheet open onClose={close}>
      <Dialog open onOpenChange={closeDialog}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Set your location</DialogTitle>
          <input aria-label="Place" />
        </DialogContent>
      </Dialog>
    </FilterSheet>,
  );
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Place" }), { key: "Escape" });
  expect(closeDialog).toHaveBeenCalledWith(false);
  expect(close).not.toHaveBeenCalled();
});

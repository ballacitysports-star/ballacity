// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

/**
 * The fields "Complete my profile" lands on. Arriving at `#profile-sports` (or `#profile-name`) brings that field
 * into view with one line saying why; anywhere else the wrapper adds nothing to the form.
 */
import { POSTING_STEP, PostingStepTarget } from "./PostingStepTarget";

const scrolled: Element[] = [];

beforeEach(() => {
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolled.push(this);
  };
  window.history.replaceState(null, "", "/profile/edit");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

const field = (id: (typeof POSTING_STEP)[keyof typeof POSTING_STEP], note: string) => (
  <PostingStepTarget id={id} note={note} className="space-y-5">
    <label htmlFor="x">Field</label>
    <input id="x" />
  </PostingStepTarget>
);

describe("PostingStepTarget", () => {
  it("the two landing fields are the two things the posting check can find missing", () => {
    expect(POSTING_STEP).toEqual({ name: "profile-name", sports: "profile-sports" });
  });

  it("without the hash it is a plain wrapper: the field, the classes, no note, no scrolling", () => {
    render(field(POSTING_STEP.sports, "Pick a sport and your level to post."));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("Field")).toBeTruthy();
    const wrapper = document.getElementById("profile-sports");
    expect(wrapper?.className).toContain("space-y-5");
    expect(wrapper?.className).toContain("scroll-mt-20");
    expect(scrolled).toHaveLength(0);
  });

  it("arriving at its hash: says why, above the field, and brings itself into view", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/profile/edit?returnTo=%2Favailability#profile-sports");
    render(field(POSTING_STEP.sports, "Pick a sport and your level to post."));
    const note = screen.getByRole("status");
    expect(note.textContent).toBe("Pick a sport and your level to post.");
    const wrapper = document.getElementById("profile-sports") as HTMLElement;
    expect(wrapper.firstElementChild).toBe(note);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(scrolled).toContain(wrapper);
  });

  it("another field's hash is not for this one", () => {
    window.history.replaceState(null, "", "/profile/edit#profile-name");
    render(field(POSTING_STEP.sports, "Pick a sport and your level to post."));
    expect(screen.queryByRole("status")).toBeNull();
    expect(scrolled).toHaveLength(0);
    cleanup();
    render(field(POSTING_STEP.name, "Add your name to post."));
    expect(screen.getByRole("status").textContent).toBe("Add your name to post.");
  });
});

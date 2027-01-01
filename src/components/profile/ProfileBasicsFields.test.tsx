// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

/**
 * "Complete my profile" on the posting notice opens Edit profile at #profile-name when the member has no name.
 * That id, and the line saying why they are here, exist only because the name field wraps itself in the landing
 * target: without it the link drops them at the top of a long form, above two photo pickers.
 *
 * The real fields; only the photo and place pickers are stood in for.
 */
vi.mock("@/components/ImageUploader", () => ({ ImageUploader: () => <div>Photo picker</div> }));
vi.mock("@/components/LocationAutocomplete", () => ({
  LocationAutocomplete: ({ value }: { value: string }) => (
    <input aria-label="City" defaultValue={value} />
  ),
}));

import { POSTING_STEP } from "./PostingStepTarget";
import { ProfileBasicsFields, type ProfileBasicsValue } from "./ProfileBasicsFields";

const EMPTY: ProfileBasicsValue = {
  name: "",
  username: "",
  avatar: "",
  city: "",
  bio: "",
  birthday: "1990-01-01",
  graduatingClass: "",
};

function Harness({ compact = false }: { compact?: boolean }) {
  const [value, setValue] = useState(EMPTY);
  return (
    <ProfileBasicsFields
      userId="u1"
      value={value}
      onChange={(patch) => setValue((v) => ({ ...v, ...patch }))}
      birthdayLocked
      compact={compact}
    />
  );
}

const scrollIntoView = Element.prototype.scrollIntoView;
const arriveAt = (hash: string) => window.history.replaceState(null, "", `/profile/edit${hash}`);

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = scrollIntoView;
  window.history.replaceState(null, "", "/");
});

/** The name field: the one text box inside the landing target. */
const nameField = () => {
  const target = document.getElementById(POSTING_STEP.name);
  expect(target).not.toBeNull();
  expect(within(target!).getByText("Display name")).toBeTruthy();
  return { target: target!, input: within(target!).getByRole("textbox") };
};

describe("ProfileBasicsFields: the field Complete my profile lands on", () => {
  it("carries the id the notice links to, around the name and nothing else", () => {
    arriveAt("");
    render(<Harness />);
    expect(POSTING_STEP.name).toBe("profile-name");
    const { target } = nameField();
    expect(within(target).getAllByRole("textbox")).toHaveLength(1);
    expect(target.textContent).not.toContain("Username");
    // Opened from anywhere else, nothing is said.
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("arriving at #profile-name says why, above the name", () => {
    arriveAt("#profile-name");
    render(<Harness />);
    const note = screen.getByRole("status");
    expect(note.textContent).toBe("Add your name to post.");
    const { target, input } = nameField();
    expect(target.contains(note)).toBe(true);
    expect(note.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("arriving for the sports says nothing here", () => {
    arriveAt("#profile-sports");
    render(<Harness />);
    nameField();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("asks for the city on Edit profile alone: setup has a step for it", () => {
    render(<Harness />);
    expect(screen.getByRole("textbox", { name: "City" })).toBeTruthy();
    cleanup();
    render(<Harness compact />);
    expect(screen.queryByRole("textbox", { name: "City" })).toBeNull();
  });

  it("the short form in setup carries it too", () => {
    arriveAt("#profile-name");
    render(<Harness compact />);
    nameField();
    expect(screen.getByRole("status").textContent).toBe("Add your name to post.");
  });
});

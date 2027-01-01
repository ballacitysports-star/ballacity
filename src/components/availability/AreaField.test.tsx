// @vitest-environment jsdom
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * "Where can you play?" on both posting forms. "Use my location" fills in the name of the city and nothing finer; what
 * the member types is never replaced by it.
 */
const env = vi.hoisted(() => ({
  answer: { coords: { lat: 40.65, lng: -73.95 }, status: "granted", error: null } as {
    coords: { lat: number; lng: number } | null;
    status: string;
    error: string | null;
  },
  city: "Brooklyn, New York" as string | null,
  /** Answers the lookup of the city's name. */
  release: null as null | (() => void),
}));
vi.mock("@/lib/geo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/geo")>()),
  useUserLocation: () => ({ request: async () => env.answer }),
}));
vi.mock("@/lib/area-point", () => ({
  cityAt: () =>
    new Promise((resolve) => {
      env.release = () => resolve(env.city);
    }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

import { AreaField } from "./AreaField";

function Form({
  start = "",
  required = true,
  ...props
}: {
  start?: string;
  required?: boolean;
  becomesCity?: boolean;
  cityOnly?: boolean;
}) {
  const [value, setValue] = useState(start);
  return (
    <AreaField
      value={value}
      onChange={setValue}
      hidden={false}
      cityOnly={props.cityOnly}
      required={required}
      becomesCity={props.becomesCity ?? false}
      refusals={0}
      labelClassName=""
    />
  );
}
const area = () => screen.getByLabelText("Where can you play?") as HTMLInputElement;
const here = () => screen.getByRole("button", { name: /Use my location|Locating…/ });
const settle = () => act(async () => {});
async function tapHere() {
  fireEvent.click(here());
  await settle();
}
async function cityAnswers() {
  act(() => env.release?.());
  await settle();
}

beforeEach(() => {
  env.answer = { coords: { lat: 40.65, lng: -73.95 }, status: "granted", error: null };
  env.city = "Brooklyn, New York";
  env.release = null;
});
afterEach(cleanup);

describe("AreaField", () => {
  it("Use my location fills in the city, busy until it is known", async () => {
    render(<Form becomesCity />);
    await tapHere();
    expect(here().textContent).toBe("Locating…");
    expect(here()).toHaveProperty("disabled", true);
    await cityAnswers();
    expect(area().value).toBe("Brooklyn, New York");
    expect(here().textContent).toBe("Use my location");
    expect(screen.getByText("We'll save this as the city on your profile.")).toBeTruthy();
  });

  it("what is typed while it looks stays", async () => {
    render(<Form />);
    await tapHere();
    fireEvent.change(area(), { target: { value: "Harlem" } });
    await cityAnswers();
    expect(area().value).toBe("Harlem");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("no position: says why and what to do, leaves the area as it was, and typing clears it", async () => {
    env.answer = { coords: null, status: "denied", error: "denied" };
    render(<Form start="Queens" />);
    await tapHere();
    expect(screen.getByRole("alert").textContent).toMatch(
      /^Location is blocked for this site\. .*or type your city\.$/,
    );
    expect(area().value).toBe("Queens");
    fireEvent.change(area(), { target: { value: "Queens, NY" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an older position is not taken for where the member is now", async () => {
    // The browser refused this time; the store still holds the last position it gave.
    env.answer = { coords: { lat: 33.7, lng: -84.4 }, status: "denied", error: "denied" };
    render(<Form />);
    await tapHere();
    expect(env.release).toBeNull();
    expect(area().value).toBe("");
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("a location set to City only: hosts can't find the post by distance, and it says so", () => {
    render(<Form cityOnly />);
    const says = "Your location is set to city only, so hosts can't find your post by distance.";
    const setting = () => screen.getByRole("link", { name: "Privacy settings" });
    screen.getByText("Add your area so players know where you play.");
    expect(setting().getAttribute("href")).toBe("/account/privacy");
    expect(setting().parentElement!.textContent).toBe(`${says} Privacy settings`);
    // It holds with an area too.
    fireEvent.change(area(), { target: { value: "Brooklyn" } });
    expect(setting().parentElement!.textContent).toBe(`${says} Privacy settings`);
    cleanup();
    render(<Form />);
    screen.getByText("Add your area so players nearby can find you.");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("whoever need not give one is told that it is shown, also when it is filled in", () => {
    const says = "Optional. It is shown on your post.";
    render(<Form required={false} start="Brooklyn" />);
    screen.getByText(says);
    fireEvent.change(area(), { target: { value: "" } });
    screen.getByText(says);
    cleanup();
    render(<Form start="Brooklyn" />);
    expect(screen.queryByText(says)).toBeNull();
  });

  it("a place without a name for its city: asks to type it", async () => {
    env.city = null;
    render(<Form />);
    await tapHere();
    await cityAnswers();
    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't tell which city you're in. Type it instead.",
    );
  });
});

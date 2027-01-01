// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

/**
 * WP 4.1: the explanation shown when a member can't post availability yet. "Complete my profile" carries the way back
 * to posting (`returnTo`), and every next step is a full 44px tap target.
 *
 * The link also opens Edit profile at the field that is missing (`#profile-name` or `#profile-sports`), and the
 * notice says what is missing once, with the reason under it instead of the same instruction again.
 */
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    search,
    hash,
    className,
  }: {
    children: ReactNode;
    to: string;
    search?: Record<string, string>;
    hash?: string;
    className?: string;
  }) => (
    <a
      href={`${to}${search ? `?${new URLSearchParams(search).toString()}` : ""}${hash ? `#${hash}` : ""}`}
      className={className}
    >
      {children}
    </a>
  ),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ profiles: [{ id: "p1", kind: "player", name: "Sam" }] }),
  // The notice saves through mutateAsync (see AvailabilityRequiredNotice.switch.test.tsx for why).
  useSwitchProfile: () => ({ isPending: false, mutateAsync: vi.fn(async () => undefined) }),
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({ next: "/feed" }) }));

import { AvailabilityRequiredNotice } from "./AvailabilityRequiredNotice";

afterEach(cleanup);

describe("AvailabilityRequiredNotice", () => {
  it("Complete my profile returns to posting by default", () => {
    render(<AvailabilityRequiredNotice reason="incomplete_profile" />);
    const link = screen.getByRole("link", { name: "Complete my profile" });
    expect(link.getAttribute("href")).toBe(
      `/profile/edit?returnTo=${encodeURIComponent("/availability?compose=quick")}#profile-sports`,
    );
    expect(link.className).toContain("min-h-11");
    expect(screen.getByText("Add your sports and level to post availability.")).toBeTruthy();
  });

  it("takes another way back when given one", () => {
    render(<AvailabilityRequiredNotice reason="incomplete_profile" returnTo="/feed" />);
    expect(screen.getByRole("link", { name: "Complete my profile" }).getAttribute("href")).toBe(
      "/profile/edit?returnTo=%2Ffeed#profile-sports",
    );
  });

  it("says the instruction once: the line under it gives the reason, not the same words again", () => {
    render(<AvailabilityRequiredNotice reason="incomplete_profile" />);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("Add your sports and level to post availability.");
    expect(notice.textContent).toContain("Hosts match players on sport and level.");
    expect(notice.textContent).not.toMatch(/so add at least one/i);
    expect(notice.textContent?.match(/Add your/g)).toHaveLength(1);
  });

  it("only a name missing: asks for the name, says why, and opens Edit profile at the name", () => {
    render(
      <AvailabilityRequiredNotice
        reason="incomplete_profile"
        missing={{ name: true, sportLevel: false }}
      />,
    );
    expect(screen.getByText("Add your name to post availability.")).toBeTruthy();
    expect(screen.getByText("Hosts see your name when you ask to join a game.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Complete my profile" }).getAttribute("href")).toBe(
      `/profile/edit?returnTo=${encodeURIComponent("/availability?compose=quick")}#profile-name`,
    );
  });

  it("a name and a sport missing: asks for both and starts at the name, the first field of the two", () => {
    render(
      <AvailabilityRequiredNotice
        reason="incomplete_profile"
        missing={{ name: true, sportLevel: true }}
      />,
    );
    expect(
      screen.getByText("Add your name, a sport and your level to post availability."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Hosts see your name when you ask to join a game, and match players on sport and level.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Complete my profile" }).getAttribute("href"),
    ).toContain("#profile-name");
  });

  it("only a sport and level missing: opens Edit profile at Sports", () => {
    render(
      <AvailabilityRequiredNotice
        reason="incomplete_profile"
        missing={{ name: false, sportLevel: true }}
      />,
    );
    expect(screen.getByText("Add your sports and level to post availability.")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Complete my profile" }).getAttribute("href"),
    ).toContain("#profile-sports");
  });

  it("the other refusals carry no landing field", () => {
    render(<AvailabilityRequiredNotice reason="signed_out" />);
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      "/auth?next=%2Ffeed",
    );
  });

  it("offers the profile switch and sign-in as full-size targets", () => {
    render(<AvailabilityRequiredNotice reason="wrong_profile" />);
    expect(screen.getByRole("button", { name: /Switch to my player profile/ }).className).toContain(
      "min-h-11",
    );
    cleanup();
    render(<AvailabilityRequiredNotice reason="signed_out" />);
    expect(screen.getByRole("link", { name: "Sign in" }).className).toContain("min-h-11");
  });

  it("renders nothing when posting is allowed", () => {
    const { container } = render(<AvailabilityRequiredNotice reason={null} />);
    expect(container.innerHTML).toBe("");
  });
});

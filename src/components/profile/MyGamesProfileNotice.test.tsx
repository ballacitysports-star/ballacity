// @vitest-environment jsdom
/**
 * The notice a member gets when Home's "My games" lands on Me while they act as a team, a trainer or a gym: where
 * their games are, and the switch. It shows only for that arrival, and a switch that fails is said out loud and
 * leaves the member with the button again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const env = vi.hoisted(() => ({
  profiles: [] as Array<{ id: string; kind: string; name: string }>,
  pending: false,
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  toastError: vi.fn(),
  userId: "me" as string | null,
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => env.navigate }));

vi.mock("sonner", () => ({ toast: { error: env.toastError } }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.userId ? { id: env.userId } : null, loading: false }),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ profiles: env.profiles }),
  useSwitchProfile: () => ({
    isPending: env.pending,
    mutate: env.mutate,
    mutateAsync: env.mutateAsync,
  }),
}));

import { MyGamesProfileNotice } from "./MyGamesProfileNotice";

const PLAYER = { id: "player:me", kind: "player", name: "Alex" };
const TEAM = { id: "team:t1", kind: "team", name: "Night Owls" };

const arriveAt = (hash: string) => window.history.replaceState(null, "", `/profile${hash}`);
const goTo = (path: string) => window.history.replaceState(null, "", path);
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};

/** The notice's own scrollIntoView calls (jsdom has none). */
const intoView = vi.fn();

beforeEach(() => {
  intoView.mockReset();
  Element.prototype.scrollIntoView = intoView;
  env.profiles = [PLAYER, TEAM];
  env.pending = false;
  env.userId = "me";
  env.mutate.mockReset();
  env.mutateAsync.mockReset().mockResolvedValue(undefined);
  env.toastError.mockReset();
  env.navigate.mockReset();
  arriveAt("#my-games");
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  // Use up a failed switch a test left behind, so it cannot reach the next one.
  arriveAt("");
  render(<MyGamesProfileNotice activeName="Night Owls" />);
  await flush();
  cleanup();
});

describe("MyGamesProfileNotice", () => {
  it("says where the games are and names the profile in use, for someone who came for My games", () => {
    render(<MyGamesProfileNotice activeName="Night Owls" />);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("Your games are on your player profile");
    expect(notice.textContent).toContain("You're using Night Owls right now.");
    expect(screen.getByRole("button", { name: "Switch to my player profile" })).toBeTruthy();
  });

  it("shows nothing on any other visit to Me", () => {
    arriveAt("");
    const { container } = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(container.innerHTML).toBe("");
    arriveAt("#attendance");
    cleanup();
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("shows nothing when the account has no player profile to switch to", () => {
    env.profiles = [TEAM];
    const { container } = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(container.innerHTML).toBe("");
  });

  it("stays for this visit once shown, after the page removes the hash", () => {
    const view = render(<MyGamesProfileNotice activeName="Night Owls" />);
    arriveAt("");
    view.rerender(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("switches to the player profile", async () => {
    render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    expect(env.mutateAsync).toHaveBeenCalledWith(PLAYER);
    await flush();
    expect(env.toastError).not.toHaveBeenCalled();
  });

  it("cannot be tapped twice while the switch is going", () => {
    env.pending = true;
    render(<MyGamesProfileNotice activeName="Night Owls" />);
    const button = screen.getByRole("button", { name: "Switch to my player profile" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a failed switch failed even though the switch had already taken the notice off the page", async () => {
    let fail: (e: unknown) => void = () => {};
    env.mutateAsync.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const view = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    // The switch shows the player profile at once: this notice is gone, and the list there removes the hash.
    view.unmount();
    arriveAt("");
    fail(new Error("network down"));
    await flush();
    expect(env.toastError).toHaveBeenCalledTimes(1);
    expect(env.toastError.mock.calls[0]![0]).toBe("Couldn't switch profiles. Please try again.");
    // Callbacks handed to mutate() would have been dropped with the button: the promise is what is used.
    expect(env.mutate).not.toHaveBeenCalled();
  });

  it("comes back once after a failed switch, with no hash left, so the member can try again", async () => {
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    await flush();

    // Me is back on the team profile.
    const back = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(screen.getByRole("button", { name: "Switch to my player profile" })).toBeTruthy();
    back.unmount();

    // A later visit to Me without the link shows nothing again.
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("is put in view when a failed switch brings it back: the page was scrolled down to the player's list", async () => {
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    // An ordinary arrival opens the page at its top: nothing is scrolled.
    expect(intoView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    await flush();

    const back = render(<MyGamesProfileNotice activeName="Night Owls" />);
    await flush();
    expect(intoView).toHaveBeenCalledTimes(1);
    expect(intoView.mock.contexts[0]).toBe(screen.getByRole("status"));
    // Only as far as needed, and clear of what stays at the top of the page.
    expect(intoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(screen.getByRole("status").className).toContain("scroll-mt-20");
    // Once: the page is the member's to scroll after that.
    back.rerender(<MyGamesProfileNotice activeName="Night Owls" />);
    await flush();
    expect(intoView).toHaveBeenCalledTimes(1);
  });

  it("is put in view as well when the failure is reported with Me already back on the team profile", async () => {
    let fail: (e: unknown) => void = () => {};
    env.mutateAsync.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(intoView).not.toHaveBeenCalled();
    fail(new Error("network down"));
    await flush();
    expect(intoView).toHaveBeenCalledTimes(1);
    expect(intoView.mock.contexts[0]).toBe(screen.getByRole("status"));
  });

  it("scrolls nothing on an ordinary arrival, or on coming back to a page that still names the list", async () => {
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    await flush();
    first.unmount();
    // Back from another page: the address still carries the hash, and the page keeps the place it was left at.
    render(<MyGamesProfileNotice activeName="Night Owls" />);
    await flush();
    expect(screen.getByRole("status")).toBeTruthy();
    expect(intoView).not.toHaveBeenCalled();
  });

  it("puts the link's hash back after a failed switch, so the next try opens Me at the list", async () => {
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    // The player profile was shown long enough for its list to take the hash away.
    arriveAt("");
    await flush();
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith({
      to: "/profile",
      search: true,
      hash: "my-games",
      replace: true,
      resetScroll: false,
    });
  });

  it("leaves the address alone when the hash is still there after a failed switch", async () => {
    // A quick failure: the list on the player profile never settled, so it never removed the hash.
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    await flush();
    expect(env.toastError).toHaveBeenCalledTimes(1);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("does not touch the address of a member who had left Me when the switch failed", async () => {
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    goTo("/feed");
    await flush();
    expect(env.toastError).toHaveBeenCalledTimes(1);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("does not come back after a switch that worked", async () => {
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    await flush();
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("comes back as well when the failure is reported after Me is already back on the team profile", async () => {
    let fail: (e: unknown) => void = () => {};
    env.mutateAsync.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    // Me shows the team profile again before the switch's promise has rejected.
    const back = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(back.container.innerHTML).toBe("");
    fail(new Error("network down"));
    await flush();
    expect(screen.getByRole("button", { name: "Switch to my player profile" })).toBeTruthy();
    // And it stays for this visit, used up for the next.
    back.rerender(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(screen.getByRole("status")).toBeTruthy();
    back.unmount();
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("does not show while a switch that worked is still finishing, on a later visit to Me", async () => {
    // The switch's promise stays open while every list reads again. Meanwhile the member goes back to the team
    // profile from the header and opens Me: they did not tap My games, so nothing is owed.
    let finish: () => void = () => {};
    env.mutateAsync.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    await flush();
    const later = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(later.container.innerHTML).toBe("");
    finish();
    await flush();
    expect(later.container.innerHTML).toBe("");
  });

  it("does not come back for a member who had left Me when the switch failed", async () => {
    let fail: (e: unknown) => void = () => {};
    env.mutateAsync.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    goTo("/feed");
    fail(new Error("network down"));
    await flush();
    // They are told, wherever they are.
    expect(env.toastError).toHaveBeenCalledTimes(1);
    // A later visit to Me, on the team profile, is an ordinary visit.
    arriveAt("");
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("does not reach another account, or a visit a while later", async () => {
    const failOnMe = async () => {
      env.mutateAsync.mockRejectedValue(new Error("network down"));
      arriveAt("#my-games");
      const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
      fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
      first.unmount();
      arriveAt("");
      await flush();
    };

    // The next person to sign in on this tab, with a team profile active.
    await failOnMe();
    env.userId = "someone-else";
    const other = render(<MyGamesProfileNotice activeName="Day Larks" />);
    expect(other.container.innerHTML).toBe("");
    other.unmount();
    // It was not used up by them: the member who tapped still gets it, if they are back in time.
    env.userId = "me";
    const mine = render(<MyGamesProfileNotice activeName="Night Owls" />);
    expect(screen.getByRole("status")).toBeTruthy();
    mine.unmount();

    // Nothing brought the notice back (Me never returned to the team profile): it lapses.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T10:00:00Z"));
    await failOnMe();
    vi.setSystemTime(new Date("2026-12-27T10:00:11Z"));
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });

  it("does not come back when nobody is signed in to owe it to", async () => {
    env.userId = null;
    env.mutateAsync.mockRejectedValue(new Error("network down"));
    const first = render(<MyGamesProfileNotice activeName="Night Owls" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
    first.unmount();
    arriveAt("");
    await flush();
    expect(env.toastError).toHaveBeenCalledTimes(1);
    expect(render(<MyGamesProfileNotice activeName="Night Owls" />).container.innerHTML).toBe("");
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedGameReminders } from "@/lib/game-reminders";
import { GameReminderSettings } from "./GameReminderSettings";

const env = vi.hoisted(() => ({
  read: vi.fn(),
  save: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("@/lib/game-reminders", async (original) => ({
  ...(await original<typeof import("@/lib/game-reminders")>()),
  readMyGameReminders: (id: string) => env.read(id),
  saveMyGameReminderOffsets: (...args: unknown[]) => env.save(...args),
}));
vi.mock("sonner", () => ({ toast: { error: env.toastError } }));

// Noon in New York on a Saturday.
const NOW = Date.parse("2030-01-05T17:00:00.000Z");
const HOUR = 3_600_000;
const inHours = (h: number) => ({ id: "g1", date: new Date(NOW + h * HOUR).toISOString() });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  env.read.mockReset();
  env.save.mockReset().mockResolvedValue(true);
  env.toastError.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function saved(offsets: number[]): SavedGameReminders {
  return { kind: "saved", offsets };
}

async function show(game: { id: string; date: string; allDay?: boolean }, now = NOW) {
  const view = render(<GameReminderSettings game={game} now={now} />);
  await act(async () => {});
  return view;
}
const words = () => screen.getByTestId("game-reminders").querySelector("p")!.textContent;

describe("GameReminderSettings", () => {
  it("says when the reminders come, as times", async () => {
    env.read.mockResolvedValue(saved([1440, 120]));
    await show(inHours(26));
    expect(words()).toBe("We'll remind you today at 2:00 PM and tomorrow at 12:00 PM.");
  });

  it("leaves out a saved time that has passed: a game two and a half hours away has one reminder", async () => {
    env.read.mockResolvedValue(saved([1440, 120]));
    await show(inHours(2.5));
    expect(words()).toBe("We'll remind you today at 12:30 PM.");
  });

  it("offers only the times still ahead, with ninety minutes left", async () => {
    env.read.mockResolvedValue(saved([1440, 120]));
    await show(inHours(1.5));
    expect(words()).toBe("No reminders for this game.");
    fireEvent.click(screen.getByRole("button", { name: "Change reminders" }));
    const group = screen.getByRole("group", { name: "Remind me before it starts" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "30 min before",
    ]);
  });

  it("has nothing to offer just before the start, and says so", async () => {
    env.read.mockResolvedValue(saved([]));
    await show(inHours(0.1));
    expect(words()).toBe("Starts soon, no reminder needed.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("draws nothing once the game has started", async () => {
    env.read.mockResolvedValue(saved([1440]));
    await show(inHours(-1));
    expect(screen.queryByTestId("game-reminders")).toBeNull();
  });

  it("drops a time as it passes while the page is open", async () => {
    env.read.mockResolvedValue(saved([1440, 120]));
    const game = inHours(26);
    const view = await show(game);
    view.rerender(<GameReminderSettings game={game} now={NOW + 3 * HOUR} />);
    expect(words()).toBe("We'll remind you tomorrow at 12:00 PM.");
  });

  it("a player with no choice yet gets the defaults still ahead, never over a choice made meanwhile", async () => {
    env.read.mockResolvedValue({ kind: "none" });
    await show(inHours(3));
    expect(env.save).toHaveBeenCalledTimes(1);
    expect(env.save).toHaveBeenCalledWith("g1", [120], { keepExisting: true });
    expect(words()).toBe("We'll remind you today at 1:00 PM.");
  });

  it("no choice yet and no default ahead: nothing is saved", async () => {
    env.read.mockResolvedValue({ kind: "none" });
    await show(inHours(1));
    expect(env.save).not.toHaveBeenCalled();
    expect(words()).toBe("No reminders for this game.");
  });

  it("their own choice of none stays none", async () => {
    env.read.mockResolvedValue(saved([]));
    await show(inHours(48));
    expect(env.save).not.toHaveBeenCalled();
    expect(words()).toBe("No reminders for this game.");
  });

  it("saves a tap at once, without the times that have passed", async () => {
    env.read.mockResolvedValue(saved([1440, 120]));
    await show(inHours(3));
    fireEvent.click(screen.getByRole("button", { name: "Change reminders" }));
    const thirty = screen.getByRole("button", { name: "30 min before" });
    expect(thirty.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(thirty);
    await waitFor(() => expect(env.save).toHaveBeenCalledWith("g1", [120, 30]));
    expect(thirty.getAttribute("aria-pressed")).toBe("true");
    expect(words()).toBe("We'll remind you today at 1:00 PM and 2:30 PM.");
  });

  it("sends two quick taps in order, the second with both", async () => {
    env.read.mockResolvedValue(saved([]));
    await show(inHours(48));
    fireEvent.click(screen.getByRole("button", { name: "Change reminders" }));
    fireEvent.click(screen.getByRole("button", { name: "1 day before" }));
    fireEvent.click(screen.getByRole("button", { name: "2 hours before" }));
    await waitFor(() => expect(env.save).toHaveBeenCalledTimes(2));
    expect(env.save.mock.calls).toEqual([
      ["g1", [1440]],
      ["g1", [1440, 120]],
    ]);
  });

  it("a save that fails says so and shows what is stored", async () => {
    env.read.mockResolvedValue(saved([120]));
    await show(inHours(48));
    env.save.mockResolvedValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Change reminders" }));
    fireEvent.click(screen.getByRole("button", { name: "1 day before" }));
    await waitFor(() =>
      expect(env.toastError).toHaveBeenCalledWith("Couldn't save your reminders."),
    );
    await waitFor(() => expect(env.read).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "1 day before" }).getAttribute("aria-pressed"),
      ).toBe("false"),
    );
  });

  it("a read that fails promises nothing, and can be tried again", async () => {
    env.read.mockResolvedValueOnce({ kind: "failed" }).mockResolvedValue(saved([120]));
    await show(inHours(48));
    expect(words()).toBe("Couldn't load your reminders.");
    expect(env.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(words()).toMatch(/^We'll remind you on Mon, Jan 7 at 10:00 AM\.$/));
  });

  it("names only the days for an all-day game", async () => {
    env.read.mockResolvedValue(saved([1440]));
    await show({ ...inHours(60), allDay: true });
    expect(words()).toMatch(/^We'll remind you (tomorrow|on \w{3}, \w{3} \d+)\.$/);
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The host's game-day update and payment reminder used to say "Sent to 12 players." / "Reminded 12 players." even
 * when every notice failed (createNotification only logs). They now count what went: all of them as before, "N of M"
 * when some failed, and an error when none went.
 */
const env = vi.hoisted(() => ({
  notify: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/lib/notifications.functions", () => ({
  createNotificationForUser: (arg: unknown) => env.notify(arg),
}));
vi.mock("@/lib/payments", () => ({ listHostSubmissions: async () => [] }));
vi.mock("sonner", () => ({ toast: env.toast }));

import { guardNotificationForOther } from "@/lib/notification-guard";
import { GameDayActionSheet } from "./GameDayActionSheet";

const person = (userId: string) => ({
  userId,
  joinedAt: "2026-12-01T00:00:00Z",
  displayName: `Player ${userId}`,
  avatarInitials: "P",
  avatarUrl: null,
  username: null,
  position: null,
  attended: null,
});

function show(isPaid = false) {
  return render(
    <GameDayActionSheet
      gameId="g1"
      gameTitle="Friday run"
      startsAt="2099-01-01T00:00:00Z"
      isPaid={isPaid}
      fee={10}
      hostId="host"
      roster={[person("host"), person("a"), person("b"), person("c")]}
      busyId={null}
      onMarkAttendance={vi.fn()}
    />,
  );
}

/** Answers each notice by recipient: ok, or refused like can_notify would. */
function answer(failFor: string[]) {
  env.notify.mockImplementation(async ({ data }: { data: { user_id: string } }) => {
    if (failFor.includes(data.user_id)) throw new Error("Not authorized to notify this user");
    return { ok: true };
  });
}

function broadcast(text = "Moved to court 2") {
  const box = screen.getByLabelText("Message to everyone on the roster") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send to 3 players" }));
  return box;
}

beforeEach(() => {
  env.notify.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("game-day update to the roster", () => {
  it("says Sent to all of them, as before, when every notice went", async () => {
    answer([]);
    show();
    const box = broadcast();
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Sent to 3 players."));
    expect(env.notify).toHaveBeenCalledTimes(3);
    expect(env.notify).toHaveBeenCalledWith({
      data: {
        user_id: "a",
        type: "game_broadcast",
        title: "Host update · Friday run",
        body: "Moved to court 2",
        link: "/games/g1",
      },
    });
    expect(box.value).toBe("");
    expect(env.toast.error).not.toHaveBeenCalled();
    expect(env.toast.warning).not.toHaveBeenCalled();
  });

  it("says how many of them it reached when some failed", async () => {
    answer(["b"]);
    show();
    broadcast();
    await waitFor(() => expect(env.toast.warning).toHaveBeenCalledWith("Sent to 2 of 3 players."));
    expect(env.toast.success).not.toHaveBeenCalled();
    expect(env.toast.error).not.toHaveBeenCalled();
  });

  it("says it couldn't send, never Sent, and keeps the message, when none went", async () => {
    answer(["a", "b", "c"]);
    show();
    const box = broadcast();
    await waitFor(() =>
      expect(env.toast.error).toHaveBeenCalledWith("Couldn't send your update. Please try again."),
    );
    expect(env.toast.success).not.toHaveBeenCalled();
    expect(env.toast.warning).not.toHaveBeenCalled();
    expect(box.value).toBe("Moved to court 2");
    expect(
      (screen.getByRole("button", { name: "Send to 3 players" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

describe("payment reminder to unpaid players", () => {
  const remind = () => fireEvent.click(screen.getByRole("button", { name: "Remind 3 unpaid" }));

  it("says Reminded all of them, as before, when every notice went", async () => {
    answer([]);
    show(true);
    remind();
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Reminded 3 players."));
    expect(env.notify).toHaveBeenCalledWith({
      data: expect.objectContaining({
        user_id: "c",
        type: "payment_reminder",
        link: "/games/g1/pay",
      }),
    });
  });

  it("says how many of them it reached when some failed", async () => {
    answer(["a"]);
    show(true);
    remind();
    await waitFor(() => expect(env.toast.warning).toHaveBeenCalledWith("Reminded 2 of 3 players."));
    expect(env.toast.success).not.toHaveBeenCalled();
  });

  it("says it couldn't send, never Reminded, when none went", async () => {
    answer(["a", "b", "c"]);
    show(true);
    remind();
    await waitFor(() =>
      expect(env.toast.error).toHaveBeenCalledWith("Couldn't send the reminder. Please try again."),
    );
    expect(env.toast.success).not.toHaveBeenCalled();
    expect(env.toast.warning).not.toHaveBeenCalled();
  });

  /** Opens the reminder editor, writes `text` and sends it. */
  function sendEdited(text: string) {
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    const box = screen.getByLabelText("Announcement to unpaid players") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send to 3 unpaid" }));
    return box;
  }

  it("closes the edited reminder once it went", async () => {
    answer([]);
    show(true);
    sendEdited("Fee is due at the gym");
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Reminded 3 players."));
    expect(env.notify).toHaveBeenCalledWith({
      data: expect.objectContaining({ user_id: "a", body: "Fee is due at the gym" }),
    });
    expect(screen.queryByLabelText("Announcement to unpaid players")).toBeNull();
    expect(screen.getByRole("button", { name: "Remind 3 unpaid" })).toBeTruthy();
  });

  it("keeps the edited reminder open, with its text, when none went", async () => {
    answer(["a", "b", "c"]);
    show(true);
    sendEdited("Fee is due at the gym");
    await waitFor(() =>
      expect(env.toast.error).toHaveBeenCalledWith("Couldn't send the reminder. Please try again."),
    );
    const box = screen.getByLabelText("Announcement to unpaid players") as HTMLTextAreaElement;
    expect(box.value).toBe("Fee is due at the gym");
    expect(
      (screen.getByRole("button", { name: "Send to 3 unpaid" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.queryByRole("button", { name: "Remind 3 unpaid" })).toBeNull();
  });
});

/**
 * The sheet sends through sendEach, and it is the only sender of "game_broadcast". notification-guard.test.ts's
 * call-site scan reads its two notice literals; what it actually sends is checked here, rendered.
 */
describe("what the sheet sends", () => {
  it("every notice passes the guard createNotificationForUser applies for another member", async () => {
    answer([]);
    show(true);
    broadcast();
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Sent to 3 players."));
    fireEvent.click(screen.getByRole("button", { name: "Remind 3 unpaid" }));
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Reminded 3 players."));

    const sent = env.notify.mock.calls.map(
      ([arg]) =>
        (arg as { data: { type: string; title: string; body: string; link: string } }).data,
    );
    expect(sent).toHaveLength(6);
    expect([...new Set(sent.map((n) => n.type))]).toEqual(["game_broadcast", "payment_reminder"]);
    for (const n of sent) {
      expect(guardNotificationForOther(n), `${n.type} ${n.link}`).toEqual({
        ok: true,
        value: { type: n.type, title: n.title, body: n.body, link: n.link },
      });
    }
  });
});

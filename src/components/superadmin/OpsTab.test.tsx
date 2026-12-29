// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listSettings = vi.fn();
const listQueues = vi.fn();
const setSetting = vi.fn();
const sendTestPush = vi.fn();
const broadcast = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListSettings: (a: unknown) => listSettings(a),
  superadminSetSetting: (a: unknown) => setSetting(a),
  superadminBroadcast: (a: unknown) => broadcast(a),
  superadminListQueues: (a: unknown) => listQueues(a),
}));
vi.mock("@/lib/push.functions", () => ({ sendTestPushToSelf: (a: unknown) => sendTestPush(a) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The cards that read the same settings list have their own tests; here they would only add more alerts.
vi.mock("./MaintenancePanel", () => ({ MaintenancePanel: () => null }));
vi.mock("./LandingListingsPanel", () => ({ LandingListingsPanel: () => null }));
vi.mock("./HomeAvailabilityPanel", () => ({ HomeAvailabilityPanel: () => null }));
vi.mock("./PushOptInButton", () => ({ PushOptInButton: () => null }));

import { toast } from "sonner";
import { OpsTab, SettingRow } from "./OpsTab";

const SETTINGS_KEY = ["superadmin-settings"];
const QUEUES_KEY = ["superadmin-queues"];

const settingsAnswer = () => ({
  settings: [
    { key: "team_chat", value: { enabled: true }, description: "Team chat", is_public: true },
    { key: "ai_features", value: {}, description: null, is_public: false },
  ],
});
const queuesAnswer = () => ({
  joins: [{ id: "j1", game_id: "game-1", status: "pending" }],
  waitlist: [],
  orgRequests: [],
});

afterEach(() => cleanup());
beforeEach(() => {
  listSettings.mockReset();
  listQueues.mockReset();
  setSetting.mockReset();
  sendTestPush.mockReset();
  broadcast.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  listSettings.mockResolvedValue(settingsAnswer());
  listQueues.mockResolvedValue(queuesAnswer());
});

const row = (key: string, value: unknown = true) =>
  render(
    <SettingRow
      setting={{ key, value, description: "Seeded flag", is_public: true }}
      onSave={() => {}}
    />,
  );

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OpsTab />
    </QueryClientProvider>,
  );
  return qc;
}

describe("Ops feature flags", () => {
  it.each(["signups_enabled", "games_creation_enabled", "reels_enabled", "maintenance_mode"])(
    "marks %s as not enforced",
    (key) => {
      row(key);
      expect(screen.getByText("not enforced")).toBeTruthy();
      expect(screen.getByText(/^Not enforced\./)).toBeTruthy();
    },
  );

  it("marks the text flag announcement_banner as not enforced", () => {
    row("announcement_banner", "");
    expect(screen.getByText("not enforced")).toBeTruthy();
  });

  it("leaves a flag the app reads unmarked", () => {
    row("team_chat", { enabled: true });
    expect(screen.queryByText("not enforced")).toBeNull();
  });
});

/**
 * The settings card and the live queues each read on their own. A failed read says so and offers "Try again", instead
 * of an empty list or "Empty". "Add setting" waits for the list: it is an upsert on the key, so typed blind it could
 * overwrite a setting the list would have shown.
 */
describe("OpsTab reads", () => {
  it("shows an error with Try again when the settings read fails, and no row or Add setting form", async () => {
    listSettings.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the settings.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("team_chat")).toBeNull();
    expect(screen.queryByText(/is edited on the/)).toBeNull();
    expect(screen.queryByText("Add setting")).toBeNull();
    expect(screen.queryByPlaceholderText("key_name")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    // The queues read on their own and still show.
    expect(await screen.findByText("game-1 · pending")).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("shows Loading, and no Add setting form, while the settings read is pending", async () => {
    listSettings.mockReturnValue(new Promise(() => {}));
    renderTab();
    expect(await screen.findByText("game-1 · pending")).toBeTruthy();
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
    expect(screen.queryByText("Add setting")).toBeNull();
    expect(screen.queryByPlaceholderText("key_name")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads the settings again on Try again, then shows the rows and the form", async () => {
    let answer!: (v: unknown) => void;
    listSettings
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    expect(await screen.findByText("game-1 · pending")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Add setting")).toBeNull();
    answer(settingsAnswer());
    expect(await screen.findByText("team_chat")).toBeTruthy();
    expect(screen.getByText(/is edited on the/)).toBeTruthy();
    expect(screen.getByText("Add setting")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(listSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps the rows and the form, with no alert, when a later settings refresh fails", async () => {
    listSettings.mockResolvedValueOnce(settingsAnswer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("team_chat")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: SETTINGS_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listSettings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(SETTINGS_KEY)?.status).toBe("error");
    expect(screen.getByText("team_chat")).toBeTruthy();
    expect(screen.getByText("Add setting")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again when the queues read fails, not three empty queues", async () => {
    let answer!: (v: unknown) => void;
    listQueues
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the live queues.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(screen.queryByText("Empty")).toBeNull();
    expect(screen.queryByText("Join requests")).toBeNull();
    // The settings card read on its own and still shows.
    expect(await screen.findByText("team_chat")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Loading…")).toBeTruthy();
    answer(queuesAnswer());
    expect(await screen.findByText("game-1 · pending")).toBeTruthy();
    expect(screen.getAllByText("Empty")).toHaveLength(2);
    expect(listQueues).toHaveBeenCalledTimes(2);
  });

  it("keeps the queues on screen, with no alert, when a later queues refresh fails", async () => {
    listQueues.mockResolvedValueOnce(queuesAnswer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("game-1 · pending")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: QUEUES_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listQueues).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(QUEUES_KEY)?.status).toBe("error");
    expect(screen.getByText("game-1 · pending")).toBeTruthy();
    expect(screen.getAllByText("Empty")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Push delivery test (finding F15)", () => {
  const answer = (over: Record<string, unknown> = {}) => ({
    ok: true,
    linked: true,
    externalId: "me",
    subscriptions: [],
    enabledSubscriptions: 1,
    recipients: 1,
    sendStatus: 200,
    error: null,
    identityError: null,
    delivery: { status: "sent", at: "2026-12-13T10:00:00Z" },
    ...over,
  });
  /** The badge on the right of a result row. */
  const value = (label: string) =>
    screen.getByText(label).parentElement?.lastElementChild?.textContent ?? null;
  const send = async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Send test push" }));
    await screen.findByText("Account linked to push provider");
  };

  it("says Couldn't check, not Not linked, and offers no opt-in prompt when the identity lookup failed", async () => {
    sendTestPush.mockResolvedValue(
      answer({ linked: null, identityError: "http_502", enabledSubscriptions: 0 }),
    );
    await send();
    expect(value("Account linked to push provider")).toBe("Couldn't check");
    expect(value("Subscribed devices")).toBe("Couldn't check");
    expect(screen.queryByText("Not linked")).toBeNull();
    expect(screen.queryByText(/Turn on push for this device here/)).toBeNull();
  });

  it("does not toast 'isn't linked' when the lookup failed and the send did too", async () => {
    sendTestPush.mockResolvedValue(
      answer({
        ok: false,
        linked: null,
        identityError: "identity_fetch_failed",
        error: "fetch_failed",
      }),
    );
    await send();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Push send failed. See the details below."),
    );
    expect(toast.error).not.toHaveBeenCalledWith("Your account isn't linked to push yet");
  });

  it("says not recorded when the delivery log was not written", async () => {
    sendTestPush.mockResolvedValue(answer({ delivery: null }));
    await send();
    expect(value("Delivery log")).toBe("not recorded");
  });

  it("says Not linked with the opt-in prompt only for a real 'not linked', as before", async () => {
    sendTestPush.mockResolvedValue(answer({ ok: false, linked: false, enabledSubscriptions: 0 }));
    await send();
    expect(value("Account linked to push provider")).toBe("Not linked");
    expect(screen.getByText(/Turn on push for this device here/)).toBeTruthy();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Your account isn't linked to push yet"),
    );
  });

  it("shows Linked and the recorded delivery when everything answered, as before", async () => {
    sendTestPush.mockResolvedValue(answer());
    await send();
    expect(value("Account linked to push provider")).toBe("Linked");
    expect(value("Subscribed devices")).toBe("1");
    expect(value("Delivery log")).toBe("sent");
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Push delivered to 1 device(s)"),
    );
  });
});

/**
 * Send announcement. An announcement that went out partway (the recipients are sent in chunks) says how many got it,
 * in the server's words, since a resend reaches them again; any other failure says it couldn't send, never the
 * database's text.
 */
describe("OpsTab broadcast", () => {
  async function sendAnnouncement() {
    const qc = renderTab();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    fireEvent.change(await screen.findByPlaceholderText("Title"), {
      target: { value: "Gym closed Monday" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send announcement" }));
    const dialog = await screen.findByRole("dialog");
    const [reason, word] = within(dialog).getAllByRole("textbox");
    fireEvent.change(reason, { target: { value: "Facility notice" } });
    fireEvent.change(word, { target: { value: "SEND" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    return { invalidate };
  }

  it("says how many got it when sending failed partway, and reloads the audit log", async () => {
    broadcast.mockRejectedValue(new Error("Sent to 1,000 of 2,400 accounts, then sending failed."));
    const { invalidate } = await sendAnnouncement();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Sent to 1,000 of 2,400 accounts, then sending failed.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["superadmin-audit"] });
    expect(broadcast).toHaveBeenCalledWith({
      data: {
        title: "Gym closed Monday",
        body: undefined,
        link: undefined,
        audience: "all",
        reason: "Facility notice",
      },
    });
  });

  it("says it couldn't send, never the database's words, on any other failure", async () => {
    broadcast.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    const { invalidate } = await sendAnnouncement();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't send the announcement."),
    );
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["superadmin-audit"] });
  });

  it("asks for SEND again after sending failed partway, keeping the reason and the server's words on screen", async () => {
    const PARTWAY = "Sent to 1,000 of 2,400 accounts, then sending failed.";
    broadcast
      .mockRejectedValueOnce(new Error(PARTWAY))
      .mockResolvedValueOnce({ ok: true, sent: 2400 });
    await sendAnnouncement();
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toBe(PARTWAY);
      expect(within(dialog).getByRole("button", { name: "Confirm" })).toBeTruthy();
    });
    const [reason, word] = within(dialog).getAllByRole("textbox") as HTMLInputElement[];
    const confirm = within(dialog).getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    expect(word!.value).toBe("");
    expect(reason!.value).toBe("Facility notice");
    expect(confirm.disabled).toBe(true);
    expect(within(dialog).getByTestId("confirm-hint").textContent).toBe("Type SEND to continue.");
    fireEvent.click(confirm);
    expect(broadcast).toHaveBeenCalledTimes(1);

    fireEvent.change(word!, { target: { value: "SEND" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Announcement sent to 2400 accounts"),
    );
    expect(broadcast).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The next announcement's dialog starts clean: no partway words, no SEND and no reason left from the last one.
    fireEvent.change(screen.getByPlaceholderText("Title"), {
      target: { value: "Courts reopen Friday" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send announcement" }));
    const reopened = await screen.findByRole("dialog");
    expect(within(reopened).queryByRole("alert")).toBeNull();
    const [nextReason, nextWord] = within(reopened).getAllByRole("textbox") as HTMLInputElement[];
    expect(nextWord!.value).toBe("");
    expect(nextReason!.value).toBe("");
    expect(
      (within(reopened).getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("drops the partway words when the dialog is closed, so a reopened dialog shows none", async () => {
    broadcast.mockRejectedValueOnce(
      new Error("Sent to 1,000 of 2,400 accounts, then sending failed."),
    );
    await sendAnnouncement();
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("alert")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Send announcement" }));
    const reopened = await screen.findByRole("dialog");
    expect(within(reopened).queryByRole("alert")).toBeNull();
  });

  it("says how many it went to when it went out", async () => {
    broadcast.mockResolvedValue({ ok: true, sent: 2400 });
    await sendAnnouncement();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Announcement sent to 2400 accounts"),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });
});

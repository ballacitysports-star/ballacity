// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Org } from "@/lib/sample-data";

const photo = `data:image/heic;base64,${btoa("ftypheic GPS")}`;

const h = vi.hoisted(() => ({
  updateOrg: vi.fn(),
  nav: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  staffAvatarDataUrl: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => h.nav,
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-start")>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" } }) }));
vi.mock("@/lib/org-store", () => ({
  getOrgById: vi.fn(),
  ensureOrgById: vi.fn(),
  updateOrg: h.updateOrg,
  deleteOrg: vi.fn(),
  isMyOrg: () => true,
}));
vi.mock("@/lib/trainer-orgs.functions", () => ({
  listTrainerOrgs: vi.fn(),
  requestToJoinTrainerOrg: vi.fn(),
  createTrainerOrg: vi.fn(),
  getTrainerOrgForTrainer: vi.fn(),
  leaveTrainerOrg: vi.fn(),
}));
vi.mock("@/lib/places.functions", () => ({
  autocompletePlaces: vi.fn(),
  getPlaceDetails: vi.fn(),
}));
vi.mock("@/lib/geocode.functions", () => ({ reverseGeocode: vi.fn() }));
// Picking a staff photo gives back this test's photo, so a test can pick the same photo again.
vi.mock("@/lib/image-metadata-file", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/image-metadata-file")>()),
  staffAvatarDataUrl: h.staffAvatarDataUrl,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    from: () => ({}),
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
  },
}));

import { STAFF_PHOTO_REPLACED_TOAST_ID } from "@/lib/staff-avatar-sync";
import { EditOrgScreen } from "./EditOrgScreen";

function team(): Org {
  return {
    id: "t-1",
    kind: "team",
    name: "Ballacity Scout 14U",
    handle: "@bs",
    tagline: "",
    city: "Buford",
    founded: 2024,
    sports: ["Baseball"],
    verified: false,
    cover: "",
    avatar: "BS",
    avatarInitials: "BS",
    accent: "#a3ff12",
    followers: 0,
    roster: 1,
    bio: "Weekend travel ball for 14U.",
    achievements: [],
    upcoming: [],
    posts: [],
    record: { w: 1, l: 0 },
    staff: [{ name: "Ana Diaz", role: "Coach", avatar: photo }],
  } as Org;
}

// updateTeam could not clean the photo, so it stored the member's initials.
function storedRow(patch: Partial<Org>): Org {
  return {
    ...team(),
    ...patch,
    staff: (patch.staff ?? []).map((m) =>
      m.avatar.startsWith("data:") ? { ...m, avatar: "AD" } : m,
    ),
  };
}

const sentPhoto = [{ name: "Ana Diaz", role: "Coach", avatar: photo }];
const sentInitials = [{ name: "Ana Diaz", role: "Coach", avatar: "AD" }];
/** The staff list the nth save sent (0-based). */
const staffSent = (n: number) => h.updateOrg.mock.calls[n]![1].staff;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** For waits on an animated step or on the 800 ms autosave, which a loaded machine slows down. */
const slow = { timeout: 5000 };

/** Holds the next save that no earlier call holds open, until the returned function is called. */
function holdSave(): () => void {
  let finish: (() => void) | undefined;
  h.updateOrg.mockImplementationOnce(async (_id: string, patch: Partial<Org>) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return storedRow(patch);
  });
  return () => finish!();
}

/** Keeps the main thread busy, so every timer due in the meantime runs in one timers pass afterwards. */
function busyFor(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // busy
  }
}

function hideTab() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockRestore();
}

/**
 * A save starts after the reply to the photo save but before the screen shows the stored initials, so it sends the
 * initials while the list on screen still has the photo. With that save still out, the screen shows the initials and
 * the owner picks the same photo again. Returns the function that lets that save's reply come.
 */
async function pickPhotoAgainWhileInitialsAreSent(container: HTMLElement) {
  const finishFirstSave = holdSave();
  const finishSecondSave = holdSave();
  const tagline = screen.getByPlaceholderText("One line that sums you up");
  fireEvent.change(tagline, { target: { value: "New season" } });
  await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
  fireEvent.change(tagline, { target: { value: "New season!" } });
  finishFirstSave();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  hideTab();
  expect(h.updateOrg).toHaveBeenCalledTimes(2);
  expect(staffSent(1)).toEqual(sentInitials);

  fireEvent.click(screen.getByRole("button", { name: /continue/i }));
  const initials = await screen.findByText("AD", undefined, slow);
  fireEvent.change(initials.closest("label")!.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], "ana.jpg", { type: "image/jpeg" })] },
  });
  await waitFor(() => expect(container.querySelector(`img[src="${photo}"]`)).not.toBeNull(), slow);
  expect(h.updateOrg).toHaveBeenCalledTimes(2);
  expectToldOnce();
  return finishSecondSave;
}

/** Picks the same photo again on the staff row that shows the stored initials, and waits until the screen shows it. */
async function pickSamePhotoAgain(container: HTMLElement) {
  const initials = await screen.findByText("AD", undefined, slow);
  fireEvent.change(initials.closest("label")!.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], "ana.jpg", { type: "image/jpeg" })] },
  });
  await waitFor(() => expect(container.querySelector(`img[src="${photo}"]`)).not.toBeNull(), slow);
}

function expectToldOnce() {
  expect(h.toast.warning).toHaveBeenCalledTimes(1);
  expect(h.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/replaced with initials/), {
    id: STAFF_PHOTO_REPLACED_TOAST_ID,
  });
}

beforeEach(() => {
  h.updateOrg.mockReset();
  h.updateOrg.mockImplementation(async (_id: string, patch: Partial<Org>) => storedRow(patch));
  h.nav.mockReset();
  Object.values(h.toast).forEach((fn) => fn.mockReset());
  h.staffAvatarDataUrl.mockReset();
  h.staffAvatarDataUrl.mockResolvedValue({ dataUrl: photo });
});
afterEach(cleanup);

// Real timers: the step animations and the screen's 800 ms autosave run as they do in the app. Each test fixes the
// order of the saves by what it waits for, not by how fast the machine is.
describe("EditOrgScreen after a save that replaced a staff photo", () => {
  it("shows the stored initials, stops sending the photo, and tells the owner once", async () => {
    const { container } = render(<EditOrgScreen org={team()} />);
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    // The staff list shows the photo before the save. Nothing is edited yet, so the autosave has nothing to save.
    await waitFor(
      () => expect(container.querySelector(`img[src="${photo}"]`)).not.toBeNull(),
      slow,
    );
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    const coral = await screen.findByRole("button", { name: "Coral" }, slow);
    // The edit and Done in the same tick, so Done's save is the first one: the autosave the edit arms cannot fire
    // in between, however slow the machine.
    fireEvent.click(coral);
    fireEvent.click(screen.getByRole("button", { name: /done/i }));

    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1));
    expect(staffSent(0)).toEqual(sentPhoto);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expectToldOnce();

    // The next save sends the initials the server stored, not the photo, and does not warn again.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), slow);
    expect(staffSent(1)).toEqual(sentInitials);
    await sleep(50);
    expectToldOnce();

    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
  }, 15_000);

  it("tells the owner once when the autosave saves the photo before Done is pressed", async () => {
    // The order a slow machine (or a slow owner) gives: the autosave saves the edit on its own, then Done saves again.
    const { container } = render(<EditOrgScreen org={team()} />);
    fireEvent.change(screen.getByPlaceholderText("One line that sums you up"), {
      target: { value: "New season" },
    });
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    expect(staffSent(0)).toEqual(sentPhoto);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expectToldOnce();

    // The staff list already shows the stored initials.
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();

    // Done saves the initials (or finds the autosave already did): two saves in all, the photo only in the first.
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    fireEvent.click(await screen.findByRole("button", { name: /done/i }, slow));
    await waitFor(() => expect(h.nav).toHaveBeenCalledTimes(1));
    expect(h.updateOrg).toHaveBeenCalledTimes(2);
    expect(staffSent(1)).toEqual(sentInitials);
    await sleep(50);
    expectToldOnce();
  }, 15_000);

  it("tells the owner once when Done is pressed while the autosave is still saving the photo", async () => {
    const finishFirstSave = holdSave();
    render(<EditOrgScreen org={team()} />);
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Coral" }, slow));
    // The autosave sends the photo; that save is still in flight when Done is pressed.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    expect(staffSent(0)).toEqual(sentPhoto);
    fireEvent.click(screen.getByRole("button", { name: /done/i }));
    // Done waits for that save rather than sending the photo a second time, or leaving before it is stored.
    await sleep(50);
    expect(h.updateOrg).toHaveBeenCalledTimes(1);
    expect(h.nav).not.toHaveBeenCalled();

    finishFirstSave();
    await waitFor(() => expect(h.nav).toHaveBeenCalledTimes(1));
    expectToldOnce();

    // The next save sends the initials and does not warn again.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), slow);
    expect(staffSent(1)).toEqual(sentInitials);
    await sleep(50);
    expectToldOnce();
  }, 15_000);

  // A save can start after the reply to the photo save but before React renders the stored initials. It must send
  // the initials: sending the photo again makes the server replace it again and the owner is told twice.
  it("sends the stored initials when the autosave starts before the screen shows them", async () => {
    const finishFirstSave = holdSave();
    render(<EditOrgScreen org={team()} />);
    const tagline = screen.getByPlaceholderText("One line that sums you up");
    fireEvent.change(tagline, { target: { value: "New season" } });
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    expect(staffSent(0)).toEqual(sentPhoto);
    // The owner edits again while the photo save is in flight, which arms the 800 ms autosave. The reply comes 1 ms
    // later, but the main thread is busy for longer than the autosave delay, so both come due in the same timers
    // pass: the reply is handled, then the autosave starts its save before React renders the stored initials.
    fireEvent.change(tagline, { target: { value: "New season!" } });
    setTimeout(finishFirstSave, 1);
    busyFor(900);

    // That save, and the one after the screen shows the initials, send the initials with the new tagline.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(3), slow);
    expect(h.updateOrg.mock.calls[1]![1].tagline).toBe("New season!");
    expect([staffSent(1), staffSent(2)]).toEqual([sentInitials, sentInitials]);
    await sleep(50);
    expectToldOnce();
  }, 15_000);

  it("sends the stored initials when the tab is hidden before the screen shows them", async () => {
    const finishFirstSave = holdSave();
    render(<EditOrgScreen org={team()} />);
    const tagline = screen.getByPlaceholderText("One line that sums you up");
    fireEvent.change(tagline, { target: { value: "New season" } });
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    fireEvent.change(tagline, { target: { value: "New season!" } });
    finishFirstSave();
    // Microtasks only: the reply is handled, and React's render of the stored initials (a task) is still to come.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expectToldOnce();

    hideTab();
    expect(h.updateOrg).toHaveBeenCalledTimes(2);
    expect(h.updateOrg.mock.calls[1]![1].tagline).toBe("New season!");
    expect(staffSent(1)).toEqual(sentInitials);
    await sleep(50);
    expectToldOnce();
  }, 15_000);

  it("sends a photo picked again after the screen shows the initials, and tells the owner again", async () => {
    // The stored initials are kept only until React commits the staff list that takes them in: picking the photo
    // again after that is a new pick, sent and reported like the first one.
    const { container } = render(<EditOrgScreen org={team()} />);
    fireEvent.change(screen.getByPlaceholderText("One line that sums you up"), {
      target: { value: "New season" },
    });
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    const initials = await screen.findByText("AD", undefined, slow);
    // The save that follows the screen taking the initials in, so nothing else is pending when the photo is picked.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), slow);
    expect(staffSent(1)).toEqual(sentInitials);

    const input = initials.closest("label")!.querySelector('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "ana.jpg", { type: "image/jpeg" })] },
    });
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(2), slow);
    expect(h.updateOrg).toHaveBeenCalledTimes(3);
    expect(staffSent(2)).toEqual(sentPhoto);
    expect(h.toast.warning).toHaveBeenLastCalledWith(
      expect.stringMatching(/replaced with initials/),
      { id: STAFF_PHOTO_REPLACED_TOAST_ID },
    );
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
  }, 15_000);

  it("sends the same photo picked again before the screen showed the initials, and tells the owner again", async () => {
    // The reply to the photo save and a pick of the same photo both land before React renders, so the list React
    // commits shows the picked photo. The stored initials are forgotten in that commit, so a save that starts right
    // after it sends the photo, and the owner is told again, as for any new pick.
    const finishFirstSave = holdSave();
    let finishPick!: (picked: { dataUrl: string }) => void;
    h.staffAvatarDataUrl.mockImplementationOnce(() => new Promise((r) => (finishPick = r)));
    const { container } = render(<EditOrgScreen org={team()} />);
    const tagline = screen.getByPlaceholderText("One line that sums you up");
    fireEvent.change(tagline, { target: { value: "New season" } });
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    // An edit while the photo save is in flight. Its autosave comes due during the wait and starts nothing.
    fireEvent.change(tagline, { target: { value: "New season!" } });
    await sleep(900);
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    await waitFor(
      () => expect(container.querySelector(`img[src="${photo}"]`)).not.toBeNull(),
      slow,
    );
    const input = container
      .querySelector(`img[src="${photo}"]`)!
      .closest("label")!
      .querySelector('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "ana.jpg", { type: "image/jpeg" })] },
    });

    // The tab is hidden as soon as React has committed the next screen, before that commit's passive effects run.
    const observer = new MutationObserver(() => {
      observer.disconnect();
      hideTab();
    });
    observer.observe(container, { childList: true, characterData: true, subtree: true });
    finishFirstSave();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expectToldOnce();
    finishPick({ dataUrl: photo });

    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), slow);
    expect(h.updateOrg.mock.calls[1]![1].tagline).toBe("New season!");
    expect(staffSent(1)).toEqual(sentPhoto);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(2));
    expect(h.toast.warning).toHaveBeenLastCalledWith(
      expect.stringMatching(/replaced with initials/),
      { id: STAFF_PHOTO_REPLACED_TOAST_ID },
    );
    // The screen then shows and sends the initials stored for that save.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(3), slow);
    expect(staffSent(2)).toEqual(sentInitials);
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
    await sleep(50);
    expect(h.toast.warning).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("sends the same photo picked again during a save that sent the stored initials, and tells the owner again", async () => {
    // That save sent the initials, not the list on screen, so the photo picked again is not what it saved, even with
    // no other edit.
    const { container } = render(<EditOrgScreen org={team()} />);
    const finishSecondSave = await pickPhotoAgainWhileInitialsAreSent(container);
    finishSecondSave();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expectToldOnce();

    // The next save sends the photo, whatever starts it (here the tab is hidden again).
    hideTab();
    expect(h.updateOrg).toHaveBeenCalledTimes(3);
    expect(staffSent(2)).toEqual(sentPhoto);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(2));
    expect(h.toast.warning).toHaveBeenLastCalledWith(
      expect.stringMatching(/replaced with initials/),
      { id: STAFF_PHOTO_REPLACED_TOAST_ID },
    );
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(4), slow);
    expect(staffSent(3)).toEqual(sentInitials);
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
    await sleep(50);
    expect(h.toast.warning).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("keeps a photo picked again during a save that sent the stored initials, and sends it with the next edit", async () => {
    // The reply to that save is taken in against what it sent (the initials), not the list on screen: it neither
    // turns the photo picked again into initials nor keeps the initials back for the next save.
    const { container } = render(<EditOrgScreen org={team()} />);
    const finishSecondSave = await pickPhotoAgainWhileInitialsAreSent(container);
    fireEvent.change(screen.getByPlaceholderText("Cosmopolitan Soccer League · Div 3"), {
      target: { value: "Div 2" },
    });
    finishSecondSave();

    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(3), slow);
    expect(h.updateOrg.mock.calls[2]![1].league).toBe("Div 2");
    expect(staffSent(2)).toEqual(sentPhoto);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(2));
    expect(h.toast.warning).toHaveBeenLastCalledWith(
      expect.stringMatching(/replaced with initials/),
      { id: STAFF_PHOTO_REPLACED_TOAST_ID },
    );
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(4), slow);
    expect(staffSent(3)).toEqual(sentInitials);
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
    await sleep(900);
    expect(h.updateOrg).toHaveBeenCalledTimes(4);
    expect(h.toast.warning).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("sends the same photo picked again after a second save that sent the stored initials on the same screen", async () => {
    // Each save that sends stored initials in place of the list on screen is counted, so the screen after the second
    // one does not match what the autosave recorded for it either, and the photo picked again is still sent.
    const { container } = render(<EditOrgScreen org={team()} />);
    const finishSecondSave = await pickPhotoAgainWhileInitialsAreSent(container);
    finishSecondSave();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    hideTab();
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(4), slow);
    expect(staffSent(2)).toEqual(sentPhoto);
    expect(staffSent(3)).toEqual(sentInitials);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(2));

    // Second time on this screen: the photo picked again is saved (held), the league is edited meanwhile, and the tab
    // is hidden as the reply lands, so that save sends the stored initials.
    const finishFifthSave = holdSave();
    const finishSixthSave = holdSave();
    await pickSamePhotoAgain(container);
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(5), slow);
    expect(staffSent(4)).toEqual(sentPhoto);
    fireEvent.change(screen.getByPlaceholderText("Cosmopolitan Soccer League · Div 3"), {
      target: { value: "Div 1" },
    });
    finishFifthSave();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    hideTab();
    expect(h.updateOrg).toHaveBeenCalledTimes(6);
    expect(staffSent(5)).toEqual(sentInitials);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(3));

    // The same photo picked again during that save is sent by the next one, and the owner is told again.
    await pickSamePhotoAgain(container);
    finishSixthSave();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    hideTab();
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(8), slow);
    expect(staffSent(6)).toEqual(sentPhoto);
    expect(staffSent(7)).toEqual(sentInitials);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(4));
    expect(await screen.findByText("AD", undefined, slow)).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
  }, 20_000);
});

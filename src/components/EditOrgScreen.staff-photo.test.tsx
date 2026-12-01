// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Org } from "@/lib/sample-data";

const photo = `data:image/heic;base64,${btoa("ftypheic GPS")}`;

const h = vi.hoisted(() => ({
  updateOrg: vi.fn(),
  nav: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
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

beforeEach(() => {
  h.updateOrg.mockReset();
  // updateTeam could not clean the photo, so it stored the member's initials.
  h.updateOrg.mockImplementation(async (_id: string, patch: Partial<Org>) => ({
    ...team(),
    ...patch,
    staff: (patch.staff ?? []).map((m) =>
      m.avatar.startsWith("data:") ? { ...m, avatar: "AD" } : m,
    ),
  }));
  h.nav.mockReset();
  Object.values(h.toast).forEach((fn) => fn.mockReset());
});
afterEach(cleanup);

describe("EditOrgScreen after a save that replaced a staff photo", () => {
  it("shows the stored initials, stops sending the photo, and tells the owner once", async () => {
    const { container } = render(<EditOrgScreen org={team()} />);
    fireEvent.change(screen.getByPlaceholderText("One line that sums you up"), {
      target: { value: "New season" },
    });
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    // The staff list shows the photo before the save.
    await waitFor(() => expect(container.querySelector(`img[src="${photo}"]`)).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /continue/i }));
    fireEvent.click(await screen.findByRole("button", { name: /done/i }));

    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1));
    expect(h.updateOrg.mock.calls[0]![1].staff).toEqual([
      { name: "Ana Diaz", role: "Coach", avatar: photo },
    ]);
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expect(h.toast.warning.mock.calls[0]![0]).toMatch(/replaced with initials/);

    // The next save sends the initials the server stored, not the photo, and does not warn again.
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(h.updateOrg.mock.calls[1]![1].staff).toEqual([
      { name: "Ana Diaz", role: "Coach", avatar: "AD" },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    expect(h.toast.warning).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    expect(await screen.findByText("AD")).toBeTruthy();
    expect(container.querySelector(`img[src="${photo}"]`)).toBeNull();
    // Real timers: two step animations and the 800 ms autosave debounce.
  }, 15_000);
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  createTeam: vi.fn(),
  updateTeam: vi.fn(),
  listTeams: vi.fn(async () => []),
  deleteTeam: vi.fn(),
}));

vi.mock("./teams.functions", () => server);
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getUser: async () => ({ data: { user: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
  },
}));

import { ensureOrgForEditing, updateOrg } from "./org-store";
import { ORGS, type Org } from "./sample-data";

const photo = `data:image/heic;base64,${btoa("ftypheic GPS")}`;

function row(over: Record<string, unknown> = {}) {
  return {
    id: "t-1",
    owner_id: null,
    kind: "team",
    name: "Ballacity Scout 14U",
    handle: "@bs",
    tagline: "",
    city: "Buford",
    founded: 2024,
    sports: ["Baseball"],
    bio: "",
    achievements: [],
    accent: "#a3ff12",
    avatar: "BS",
    avatar_url: null,
    cover: "",
    league: null,
    home_court: null,
    wins: 0,
    losses: 0,
    staff: [],
    credentials: [],
    skill_min: 1,
    skill_max: 5,
    followers: 0,
    verified: false,
    ...over,
  };
}

beforeEach(() => {
  server.updateTeam.mockReset();
  ORGS.length = 0;
  ORGS.push({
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
    accent: "#a3ff12",
    followers: 0,
    roster: 1,
    bio: "",
    achievements: [],
    upcoming: [],
    posts: [],
    staff: [{ name: "Ana Diaz", role: "Coach", avatar: photo }],
  } as Org);
});

describe("updateOrg", () => {
  it("resolves to the team as the server stored it, so the edit screen can show the stored staff", async () => {
    // updateTeam replaced a photo it could not clean with the member's initials.
    server.updateTeam.mockResolvedValue(
      row({ staff: [{ name: "Ana Diaz", role: "Coach", avatar: "AD" }] }),
    );
    const saved = await updateOrg("t-1", {
      staff: [{ name: "Ana Diaz", role: "Coach", avatar: photo }],
    });
    expect(saved.staff).toEqual([{ name: "Ana Diaz", role: "Coach", avatar: "AD" }]);
    expect(ORGS[0]!.staff).toEqual([{ name: "Ana Diaz", role: "Coach", avatar: "AD" }]);
  });
});

describe("ensureOrgForEditing", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it.each([
    ["first", 0, 1],
    ["second", 1, 0],
  ])("waits for both saves of a page when the %s is answered first", async (_, early, late) => {
    const answers: Array<(stored: unknown) => void> = [];
    server.updateTeam.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    void updateOrg("t-1", { tagline: "One" });
    void updateOrg("t-1", { tagline: "Two" });
    answers[early]!(row({ tagline: "Two" }));
    await settle();

    const opened = vi.fn();
    const opening = ensureOrgForEditing("t-1").finally(opened);
    await settle();
    expect(opened).not.toHaveBeenCalled();

    answers[late]!(row({ tagline: "Two", bio: "As stored" }));
    expect(await opening).toMatchObject({ tagline: "Two", bio: "As stored" });
  });
});

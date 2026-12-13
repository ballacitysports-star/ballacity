// @vitest-environment jsdom
/**
 * useMyPrivacy: the member's privacy settings (profile visibility, who can message or invite them,
 * AI processing). A failed read used to come back as the defaults, and the next change upserted
 * the defaults plus that change over every saved setting. A failed read is now an error with no
 * settings, a member with no row yet is an answer (the defaults), and a change is written only
 * onto the stored answer: without one, nothing is written. The answer is per account: after an
 * account switch the previous account's settings are never shown or saved. The table is faked.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  /** The app's signed-in account (src/hooks/use-auth.ts); `auth` is the client's own session. */
  signedIn: "u1" as string | null,
  auth: { data: { user: { id: "u1" } as { id: string } | null }, error: null } as {
    data: { user: { id: string } | null };
    error: unknown;
  },
  /** While set, account lookups wait for it: a lookup that has not answered yet. */
  authHold: null as Promise<void> | null,
  read: { data: null, error: null } as Answer,
  reads: 0,
  /** While set, reads wait for it: an answer that has not come back yet. */
  hold: null as Promise<void> | null,
  write: { error: null } as { error: unknown },
  /** While set, saves wait for it: a save that has been sent but has not answered yet. */
  writeHold: null as Promise<void> | null,
  upserts: [] as Record<string, unknown>[],
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: db.signedIn ? { id: db.signedIn } : null, loading: false }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getUser: async () => {
        const answer = db.auth;
        if (db.authHold) await db.authHold;
        return answer;
      },
    },
    from: () => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          db.reads += 1;
          const answer = db.read;
          if (db.hold) await db.hold;
          return answer;
        },
        upsert: async (row: Record<string, unknown>) => {
          db.upserts.push(row);
          const answer = db.write;
          if (db.writeHold) await db.writeHold;
          return answer;
        },
      };
      return q;
    },
  },
}));

import { DEFAULT_PRIVACY, useMyPrivacy, type PrivacyPreferences } from "./privacy";

const RAW = { message: "permission denied for table privacy_preferences", code: "42501" };
/** A member who has saved their settings: everything differs from the defaults. */
const STORED: PrivacyPreferences = {
  ...DEFAULT_PRIVACY,
  profile_visibility: "private",
  allow_messages: "nobody",
  allow_invites: "shared",
  ai_processing: false,
  show_online_status: false,
};

/** Another member's saved settings: they differ from STORED and from the defaults. */
const OTHER: PrivacyPreferences = {
  ...DEFAULT_PRIVACY,
  profile_visibility: "members",
  allow_messages: "shared",
  marketing_emails: true,
};

/** Every render, with the account signed in at the time and the settings it showed. */
let shown: Array<{ as: string | null; prefs: PrivacyPreferences | undefined }> = [];

function renderPrivacy() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => {
      const privacy = useMyPrivacy();
      shown.push({ as: db.signedIn, prefs: privacy.prefs });
      return privacy;
    },
    { wrapper },
  );
  return { ...hook, qc };
}

beforeEach(() => {
  db.signedIn = "u1";
  db.auth = { data: { user: { id: "u1" } }, error: null };
  db.authHold = null;
  db.read = { data: { user_id: "u1", ...STORED }, error: null };
  db.reads = 0;
  db.hold = null;
  db.write = { error: null };
  db.writeHold = null;
  db.upserts = [];
  shown = [];
});
afterEach(cleanup);

/** Lets the re-read after a refused or failed save answer, and the hook show what it left. */
async function settleAfterSave() {
  await waitFor(() => expect(db.reads).toBe(2));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("useMyPrivacy: the read", () => {
  it("answers with the stored row", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.isError).toBe(false);
  });

  it("no row yet is an answer: the defaults", async () => {
    db.read = { data: null, error: null };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toEqual(DEFAULT_PRIVACY);
  });

  it.each([
    ["the read fails", () => (db.read = { data: null, error: RAW })],
    ["the account lookup fails", () => (db.auth = { data: { user: null }, error: RAW })],
    ["there is no account", () => (db.auth = { data: { user: null }, error: null })],
  ])("is an error with no settings, never the defaults, when %s", async (_l, fail) => {
    fail();
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toBeUndefined();
  });

  it("keeps the answer when a later refresh fails", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toMatchObject(STORED);
  });
});

describe("useMyPrivacy: a change", () => {
  it("is merged onto the stored row, never onto the defaults", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0]).toMatchObject({ user_id: "u1", ...STORED, show_sports: false });
    await waitFor(() => expect(result.current.prefs?.show_sports).toBe(false));
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
  });

  it("for a member with no row yet, is merged onto the defaults they have", async () => {
    db.read = { data: null, error: null };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    await act(async () => {
      await result.current.update({ ai_processing: false });
    });
    expect(db.upserts).toEqual([{ user_id: "u1", ...DEFAULT_PRIVACY, ai_processing: false }]);
  });

  it("is refused, and nothing written, when the read failed", async () => {
    db.read = { data: null, error: RAW };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ ai_disclosure_ack_at: "2026-12-01T00:00:00Z" }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe("Couldn't load your privacy settings. Please try again.");
    expect(db.upserts).toEqual([]);
    expect(result.current.prefs).toBeUndefined();
    // Once it settles, still no settings: the refused change is never shown over the defaults.
    await settleAfterSave();
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
  });

  it("is refused when the stored answer is another account's", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.auth = { data: { user: { id: "u2" } }, error: null };
    await act(async () => {
      await result.current.update({ allow_messages: "everyone" }).catch(() => {});
    });
    expect(db.upserts).toEqual([]);
    expect(result.current.prefs).toMatchObject(STORED);
  });

  it("a failed save rejects and puts the stored settings back", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.write = { error: RAW };
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ profile_visibility: "public" }).catch((e) => {
        error = e;
      });
    });
    expect(error).toBe(RAW);
    await waitFor(() => expect(result.current.saving).toBe(false));
    expect(result.current.prefs).toMatchObject(STORED);
  });

  it("a failed save, then a failed re-read, leaves the stored settings, and the next change merges onto them", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.write = { error: RAW };
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ profile_visibility: "public" }).catch(() => {});
    });
    await settleAfterSave();
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toMatchObject(STORED);
    db.write = { error: null };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1]).toMatchObject({ user_id: "u1", ...STORED, show_sports: false });
  });
});

describe("useMyPrivacy: an account switch", () => {
  it("never shows the previous account's settings, then shows the new account's own", async () => {
    const { result, rerender } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(STORED);
    // u2 signs in (a guardian switching into a managed child, say); u2's read has not answered yet.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    db.signedIn = "u2";
    db.auth = { data: { user: { id: "u2" } }, error: null };
    db.read = { data: { user_id: "u2", ...OTHER }, error: null };
    rerender();
    expect(result.current.prefs).toBeUndefined();
    await waitFor(() => expect(db.reads).toBe(2));
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(false);
    // A change now has no answer for u2 to go onto: refused, nothing written.
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ show_sports: false }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe("Couldn't load your privacy settings. Please try again.");
    expect(db.upserts).toEqual([]);
    expect(result.current.prefs).toBeUndefined();
    await act(async () => {
      answer();
    });
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(OTHER);
    const asU2 = shown.filter((s) => s.as === "u2").map((s) => s.prefs);
    expect(asU2.length).toBeGreaterThan(0);
    for (const prefs of asU2) {
      if (prefs) expect(prefs).toMatchObject(OTHER);
    }
  });

  it("shows no settings, and refuses a change, while the client's session is another account's", async () => {
    // The app has u2 signed in while the client's session still answers as u1.
    db.signedIn = "u2";
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.prefs).toBeUndefined();
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ allow_messages: "everyone" }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe("Couldn't load your privacy settings. Please try again.");
    expect(db.upserts).toEqual([]);
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
  });

  it("does not show, or save onto, another account's answer cached for the signed-in account", async () => {
    // The app has u2 signed in while the client's session still answers as u1, and u1's
    // settings sit in the cache where u2's would be.
    db.signedIn = "u2";
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    await act(async () => {
      qc.setQueryData(["privacy-preferences", "u2"], { userId: "u1", prefs: STORED });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.prefs).toBeUndefined();
    // A change as u2 has no answer of u2's own to go onto: refused, nothing written. The change's
    // account lookup has not answered yet, so the moment before the refusal renders too.
    let lookedUp = () => {};
    db.authHold = new Promise<void>((r) => (lookedUp = r));
    let save: Promise<unknown> = Promise.resolve();
    act(() => {
      save = result.current.update({ allow_messages: "everyone" }).catch((e: unknown) => e);
    });
    const beforeChange = shown.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.saving).toBe(true);
    expect(shown.length).toBeGreaterThan(beforeChange);
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
    let error: unknown = null;
    await act(async () => {
      lookedUp();
      error = await save;
    });
    expect((error as Error | null)?.message).toBe(
      "Couldn't load your privacy settings. Please try again.",
    );
    expect(db.upserts).toEqual([]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
  });

  it("is the load error, with Try again, never an endless wait, while the client's session is another account's", async () => {
    db.signedIn = "u2";
    db.read = { data: { user_id: "u2", ...OTHER }, error: null };
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toBeUndefined();
    // Nothing is read for an account the read was not made for.
    expect(db.reads).toBe(0);
    const state = qc.getQueryState(["privacy-preferences", "u2"]);
    expect(state?.fetchStatus).toBe("idle");
    expect((state?.error as Error).message).toBe(
      "Couldn't load your privacy settings. Please try again.",
    );
    // Try again once the session is u2's: u2's own settings.
    db.auth = { data: { user: { id: "u2" } }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(OTHER);
    expect(result.current.isError).toBe(false);
    for (const s of shown) if (s.prefs) expect(s.prefs).toMatchObject(OTHER);
  });

  it("reads nothing and shows no settings while the signed-in account is not known", async () => {
    db.signedIn = null;
    const { result } = renderPrivacy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(db.reads).toBe(0);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(false);
    await act(async () => {
      await result.current.update({ show_sports: false }).catch(() => {});
    });
    expect(db.upserts).toEqual([]);
  });
});

describe("useMyPrivacy: a save that answers after an account switch", () => {
  it.each([
    ["succeeds", { error: null }, 2, { ...STORED, show_sports: false }],
    ["fails", { error: RAW }, 3, STORED],
  ])(
    "lands on the account it was made for when it %s; the new account keeps its own settings",
    async (_l, write, reads, u1After) => {
      const { result, rerender, qc } = renderPrivacy();
      await waitFor(() => expect(result.current.prefs).toBeDefined());
      expect(result.current.prefs).toMatchObject(STORED);
      // u1's change is sent; its answer has not come back yet.
      let release = () => {};
      db.writeHold = new Promise<void>((r) => (release = r));
      db.write = write;
      let save: Promise<unknown> = Promise.resolve();
      act(() => {
        save = result.current.update({ show_sports: false }).catch((e: unknown) => e);
      });
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      expect(db.upserts[0]).toMatchObject({ user_id: "u1", ...STORED, show_sports: false });
      // u2 signs in, and u2's read answers before u1's save does.
      db.signedIn = "u2";
      db.auth = { data: { user: { id: "u2" } }, error: null };
      db.read = { data: { user_id: "u2", ...OTHER }, error: null };
      rerender();
      await waitFor(() => expect(result.current.prefs).toBeDefined());
      expect(result.current.prefs).toMatchObject(OTHER);
      const u2Shown = shown.length - 1;
      // Any re-read after this fails, so u2's settings are whatever the save leaves for u2.
      db.read = { data: null, error: RAW };
      // Before the save answers, u1's cached settings are set to a marker value that neither
      // outcome leaves: what u1 ends with must come from the save's answer.
      qc.setQueryData(["privacy-preferences", "u1"], {
        userId: "u1",
        prefs: { ...DEFAULT_PRIVACY, user_id: "u1", ...STORED, marketing_emails: true },
      });
      await act(async () => {
        release();
        await save;
      });
      await waitFor(() => expect(db.reads).toBe(reads));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(result.current.prefs).toMatchObject(OTHER);
      for (const s of shown.slice(u2Shown)) {
        expect(s.as).toBe("u2");
        expect(s.prefs).toMatchObject(OTHER);
      }
      // u1's save answered onto u1's own settings only.
      expect(qc.getQueryData(["privacy-preferences", "u1"])).toEqual({
        userId: "u1",
        prefs: { ...DEFAULT_PRIVACY, user_id: "u1", ...u1After },
      });
      // A later change as u2 goes onto u2's stored settings.
      db.writeHold = null;
      db.write = { error: null };
      await act(async () => {
        await result.current.update({ allow_invites: "nobody" });
      });
      expect(db.upserts).toHaveLength(2);
      expect(db.upserts[1]).toEqual({ user_id: "u2", ...OTHER, allow_invites: "nobody" });
    },
  );
});

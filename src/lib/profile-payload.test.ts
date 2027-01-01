/**
 * Saving the profile row: a username another member has is refused by the database, which only names the rule that was
 * broken. The member is told that the username is taken, in words every screen shows as they are; any other refusal is
 * handed on as it came. A photo that is not shown to everyone is removed by a write of its own, and by nothing else.
 */
import { describe, expect, it } from "vitest";
import { saveProfileChanges, saveProfileRow } from "@/lib/profile-payload";
import { userErrorMessage } from "@/lib/user-error";

const TAKEN = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "profiles_username_key"',
  details: "Key (username)=(sam) already exists.",
};
const ROW = { id: "me", display_name: "Sam", username: "sam", birthday: "1990-01-02" };

/**
 * A client that answers an update and an upsert of the row as given, and records what else is asked of it. The write
 * that removes a photo for good is told apart from the update before it, and has an answer of its own.
 */
function clientAnswering(answers: { update?: unknown; upsert?: unknown; removal?: unknown }) {
  const calls: string[] = [];
  const client = {
    from: () => ({
      update: (patch: Record<string, unknown>) => ({
        eq: () => ({
          select: async () => {
            const removal = patch.avatar_url === "";
            calls.push(removal ? "remove photo" : "update");
            return (
              (removal ? answers.removal : answers.update) ?? {
                data: [{ avatar_visibility: "public" }],
                error: null,
              }
            );
          },
        }),
      }),
      upsert: async () => {
        calls.push("upsert");
        return answers.upsert ?? { error: null };
      },
    }),
    rpc: async (name: string) => {
      calls.push(name);
      return { data: null, error: null };
    },
  };
  return { client, calls };
}
const caught = (saving: Promise<unknown>) =>
  saving.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a username that another member has", () => {
  it("is said as that when a member's row is changed, and nothing else of the save is sent", async () => {
    const { client, calls } = clientAnswering({ update: { data: null, error: TAKEN } });
    const error = await caught(
      saveProfileChanges(client, ROW, { username: "sam", birthday: ROW.birthday }),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("That username is taken.");
    expect(userErrorMessage(error, "Couldn't save.")).toBe("That username is taken.");
    expect(calls).toEqual(["update"]);
  });

  it("is said as that for a member who has no row yet", async () => {
    const { client, calls } = clientAnswering({
      update: { data: [], error: null },
      upsert: { error: TAKEN },
    });
    const error = await caught(saveProfileChanges(client, ROW, { username: "sam" }));
    expect((error as Error).message).toBe("That username is taken.");
    expect(calls).toEqual(["update", "upsert"]);

    const whole = clientAnswering({ upsert: { error: TAKEN } });
    expect(((await caught(saveProfileRow(whole.client, ROW))) as Error).message).toBe(
      "That username is taken.",
    );
    expect(whole.calls).toEqual(["upsert"]);
  });
});

describe("any other refusal of the row", () => {
  const OTHER_RULE = { ...TAKEN, message: TAKEN.message.replace("username_key", "pkey") };
  const NOT_ALLOWED = { code: "42501", message: "new row violates row-level security policy" };
  /** The database's own refusal of a name or username of a member under 18. It speaks of the username too. */
  const UNSAFE = {
    code: "P0001",
    message:
      "MINOR_HANDLE_UNSAFE: remove personal details (email, phone, address or date of birth) from the name or username.",
  };

  it.each([
    ["another rule that keeps rows apart", OTHER_RULE],
    ["a refusal for who is signed in", NOT_ALLOWED],
    ["personal details in the name or username of a member under 18", UNSAFE],
  ])("is handed on as it came: %s", async (_what, refused) => {
    const changed = clientAnswering({ update: { data: null, error: refused } });
    expect(await caught(saveProfileChanges(changed.client, ROW, { username: "sam" }))).toBe(
      refused,
    );
    const whole = clientAnswering({ upsert: { error: refused } });
    expect(await caught(saveProfileRow(whole.client, ROW))).toBe(refused);
    expect(userErrorMessage(refused, "Couldn't save.")).not.toBe("That username is taken.");
  });

  it("an accepted save stores the birthday after the row", async () => {
    const { client, calls } = clientAnswering({});
    await saveProfileChanges(client, ROW, { username: "sam", birthday: ROW.birthday });
    expect(calls).toEqual(["update", "set_my_birthday"]);
  });
});

describe("a photo that is not shown to everyone", () => {
  const HIDDEN = { data: [{ avatar_visibility: "members" }], error: null };
  const NOT_ALLOWED = { code: "42501", message: "new row violates row-level security policy" };

  it("is left as it is by a save of something else", async () => {
    const { client, calls } = clientAnswering({ update: HIDDEN });
    await saveProfileChanges(client, ROW, { bio: "Edited" });
    expect(calls).toEqual(["update"]);
  });

  it("is not removed when another photo takes its place", async () => {
    const { client, calls } = clientAnswering({ update: HIDDEN });
    await saveProfileChanges(client, ROW, { avatar_url: "https://x.test/other.png" });
    expect(calls).toEqual(["update"]);
  });

  it.each(["members", "game_members"])(
    "shown to %s only is removed for good when the member removes it, before the birthday is stored",
    async (shownTo) => {
      const { client, calls } = clientAnswering({
        update: { data: [{ avatar_visibility: shownTo }], error: null },
      });
      await saveProfileChanges(client, ROW, { avatar_url: null, birthday: ROW.birthday });
      expect(calls).toEqual(["update", "remove photo", "set_my_birthday"]);
    },
  );

  it("is not counted as removed when that write is refused, and the refusal is handed on", async () => {
    const { client, calls } = clientAnswering({
      update: HIDDEN,
      removal: { data: null, error: NOT_ALLOWED },
    });
    const error = await caught(
      saveProfileChanges(client, ROW, { avatar_url: null, birthday: ROW.birthday }),
    );
    expect(error).toBe(NOT_ALLOWED);
    expect(calls).toEqual(["update", "remove photo"]);
  });

  it("one that everyone sees is removed by the update alone", async () => {
    const { client, calls } = clientAnswering({});
    await saveProfileChanges(client, ROW, { avatar_url: null });
    expect(calls).toEqual(["update"]);
  });
});

/**
 * Saving the profile row: a username another member has is refused by the database, which only names the rule that was
 * broken. The member is told that the username is taken, in words every screen shows as they are; any other refusal is
 * handed on as it came.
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

/** A client that answers an update and an upsert of the row as given, and records what else is asked of it. */
function clientAnswering(answers: { update?: unknown; upsert?: unknown }) {
  const calls: string[] = [];
  const client = {
    from: () => ({
      update: () => ({
        eq: () => ({
          select: async () => {
            calls.push("update");
            return answers.update ?? { data: [{ avatar_visibility: "public" }], error: null };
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

  it.each([
    ["another rule that keeps rows apart", OTHER_RULE],
    ["a refusal for who is signed in", NOT_ALLOWED],
  ])("is handed on as it came: %s", async (_what, refused) => {
    const changed = clientAnswering({ update: { data: null, error: refused } });
    expect(await caught(saveProfileChanges(changed.client, ROW, { username: "sam" }))).toBe(
      refused,
    );
    const whole = clientAnswering({ upsert: { error: refused } });
    expect(await caught(saveProfileRow(whole.client, ROW))).toBe(refused);
    expect(userErrorMessage(refused, "Couldn't save.")).not.toContain("username");
  });

  it("an accepted save stores the birthday after the row", async () => {
    const { client, calls } = clientAnswering({});
    await saveProfileChanges(client, ROW, { username: "sam", birthday: ROW.birthday });
    expect(calls).toEqual(["update", "set_my_birthday"]);
  });
});

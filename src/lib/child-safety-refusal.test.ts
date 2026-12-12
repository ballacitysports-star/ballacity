/**
 * The staff child-safety panels show a refusal at once ("Not authorized — …") and retry anything else, then offer
 * "Try again". Only the exact refusals count: a failed read, or the guardian check's own sentence, is not one. A
 * refusal is kept as the read's answer (answerOrRefusal), so a later failed read cannot bring cached rows back.
 */
import { describe, expect, it } from "vitest";
import {
  NOT_A_MODERATOR,
  Refusal,
  answerOrRefusal,
  isBirthdayQueueRefusal,
  isChildSafetyRefusal,
} from "./child-safety-refusal";
import { knownErrorMessage } from "./user-error";

describe("isChildSafetyRefusal", () => {
  it("is assertModerator's exact sentence", () => {
    expect(NOT_A_MODERATOR).toBe("Not authorized.");
  });

  it.each([
    "Not authorized.",
    " Not authorized. ",
    "Unauthorized: No authorization header provided",
    "Unauthorized: Invalid token",
    "Forbidden",
  ])("counts %j as a refusal", (message) => {
    expect(isChildSafetyRefusal(new Error(message))).toBe(true);
  });

  it("reads an error-shaped object's message too", () => {
    expect(isChildSafetyRefusal({ message: "Not authorized." })).toBe(true);
  });

  it.each<[string, unknown]>([
    ["the guardian check's sentence", new Error("Not authorized for this child account.")],
    [
      "a failed moderator check",
      new Error("Couldn't check your access right now. Please try again."),
    ],
    ["a failed queue read", new Error("Couldn't load the child-safety queues. Please try again.")],
    ["a missing config", new Error("Missing Supabase environment variable(s): SUPABASE_URL")],
    ["a transport failure", new TypeError("Failed to fetch")],
    [
      "a database failure",
      { message: "canceling statement due to statement timeout", code: "57014" },
    ],
    ["a plain failure", new Error("boom")],
    ["a string", "Not authorized."],
    ["undefined", undefined],
    ["null", null],
  ])("does not count %s as a refusal", (_label, error) => {
    expect(isChildSafetyRefusal(error)).toBe(false);
  });
});

describe("isBirthdayQueueRefusal", () => {
  it.each([
    // listBirthdayCorrections' words for 'FORBIDDEN: admin access required.'.
    "You don't have access to that.",
    "Unauthorized: No authorization header provided",
  ])("counts %j as a refusal", (message) => {
    expect(isBirthdayQueueRefusal(new Error(message))).toBe(true);
  });

  it("counts the database's refusal as listBirthdayCorrections words it", () => {
    // list_birthday_corrections raises this; listBirthdayCorrections throws knownErrorMessage's sentence for it.
    const worded = knownErrorMessage("FORBIDDEN: admin access required.");
    expect(worded).toBeDefined();
    expect(isBirthdayQueueRefusal(new Error(worded!))).toBe(true);
  });

  it.each<[string, unknown]>([
    ["the server's failure sentence", new Error("Something went wrong. Please try again.")],
    ["a transport failure", new TypeError("Failed to fetch")],
    ["the moderator refusal", new Error("Not authorized.")],
    ["undefined", undefined],
  ])("does not count %s as a refusal", (_label, error) => {
    expect(isBirthdayQueueRefusal(error)).toBe(false);
  });
});

describe("answerOrRefusal", () => {
  it("resolves with the read's answer", async () => {
    const answer = { ageReviews: [] };
    await expect(answerOrRefusal(async () => answer, isChildSafetyRefusal)).resolves.toBe(answer);
  });

  it("resolves a refusal as a Refusal that keeps the error", async () => {
    const refusal = new Error(NOT_A_MODERATOR);
    const result = await answerOrRefusal(() => Promise.reject(refusal), isChildSafetyRefusal);
    expect(result).toBeInstanceOf(Refusal);
    expect((result as Refusal).error).toBe(refusal);
  });

  it("rejects with any other failure, unchanged", async () => {
    const failure = new Error("Couldn't check your access right now. Please try again.");
    await expect(answerOrRefusal(() => Promise.reject(failure), isChildSafetyRefusal)).rejects.toBe(
      failure,
    );
  });

  it("uses the refusal rule it is given", async () => {
    const forbidden = new Error("You don't have access to that.");
    await expect(
      answerOrRefusal(() => Promise.reject(forbidden), isChildSafetyRefusal),
    ).rejects.toBe(forbidden);
    await expect(
      answerOrRefusal(() => Promise.reject(forbidden), isBirthdayQueueRefusal),
    ).resolves.toBeInstanceOf(Refusal);
  });
});

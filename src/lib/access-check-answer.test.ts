import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  answerForAccount,
  FIRST_CHECK_RETRIES,
  firstCheckRetryDelay,
  retryFirstCheckOnly,
} from "./access-check-answer";

describe("answerForAccount", () => {
  it("passes on the answer for the signed-in account, yes or no", async () => {
    await expect(
      answerForAccount("user-1", Promise.resolve({ isAdmin: true, userId: "user-1" })),
    ).resolves.toEqual({ isAdmin: true, userId: "user-1" });
    await expect(
      answerForAccount("user-1", Promise.resolve({ isAdmin: false, userId: "user-1" })),
    ).resolves.toEqual({ isAdmin: false, userId: "user-1" });
  });

  it("throws on an answer for another account, even a yes", async () => {
    await expect(
      answerForAccount("user-1", Promise.resolve({ isAdmin: true, userId: "user-2" })),
    ).rejects.toThrow("The signed-in account changed during the access check.");
  });

  it("throws when no account is signed in", async () => {
    await expect(
      answerForAccount(null, Promise.resolve({ isAdmin: true, userId: "user-1" })),
    ).rejects.toThrow();
  });

  it("passes a failed check on as it is", async () => {
    await expect(
      answerForAccount("user-1", Promise.reject(new Error("rpc failed"))),
    ).rejects.toThrow("rpc failed");
  });
});

describe("retryFirstCheckOnly", () => {
  const KEY = ["admin-check", "user-1"];
  const failed = new Error("role read failed");

  it("retries the first check as many times as it is told", () => {
    const retry = retryFirstCheckOnly(new QueryClient(), KEY, 2);
    expect([0, 1, 2].map((n) => retry(n, failed))).toEqual([true, true, false]);
  });

  it("takes the first check's retries from the client when it is not told", () => {
    const three = retryFirstCheckOnly(new QueryClient(), KEY);
    expect([0, 2, 3].map((n) => three(n, failed))).toEqual([true, true, false]);
    const none = retryFirstCheckOnly(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      KEY,
    );
    expect(none(0, failed)).toBe(false);
    const one = retryFirstCheckOnly(
      new QueryClient({ defaultOptions: { queries: { retry: 1 } } }),
      KEY,
    );
    expect([0, 1].map((n) => one(n, failed))).toEqual([true, false]);
    const byFunction = retryFirstCheckOnly(
      new QueryClient({ defaultOptions: { queries: { retry: (n) => n < 1 } } }),
      KEY,
    );
    expect([0, 1].map((n) => byFunction(n, failed))).toEqual([true, false]);
  });

  it("does not retry a re-check: an answer for this key is already held", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(KEY, { isAdmin: true, userId: "user-1" });
    expect(retryFirstCheckOnly(queryClient, KEY, 2)(0, failed)).toBe(false);
    expect(retryFirstCheckOnly(queryClient, KEY)(0, failed)).toBe(false);
    // Another account's key holds nothing yet, so its first check still retries.
    expect(retryFirstCheckOnly(queryClient, ["admin-check", "user-2"])(0, failed)).toBe(true);
  });
});

describe("the staff pages' first-check retries", () => {
  const KEY = ["admin-check", "user-1"];
  const failed = new Error("role read failed");

  it("retries a first check twice, 0.8 s and then 1.6 s apart", () => {
    expect(FIRST_CHECK_RETRIES).toBe(2);
    expect([0, 1].map((n) => firstCheckRetryDelay(n))).toEqual([800, 1600]);
  });

  it("retries the first check for failures 0 and 1, not 2, whatever the client's own retry", () => {
    for (const retry of [false, 0, 5, true] as const) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry } } });
      const firstCheck = retryFirstCheckOnly(queryClient, KEY, FIRST_CHECK_RETRIES);
      expect([0, 1, 2].map((n) => firstCheck(n, failed))).toEqual([true, true, false]);
    }
  });

  it("does not retry at all once the key holds an answer", () => {
    const queryClient = new QueryClient();
    const reCheck = retryFirstCheckOnly(queryClient, KEY, FIRST_CHECK_RETRIES);
    for (const answer of [
      { isAdmin: true, userId: "user-1" },
      { isAdmin: false, userId: "user-1" },
    ]) {
      queryClient.setQueryData(KEY, answer);
      expect([0, 1, 2].map((n) => reCheck(n, failed))).toEqual([false, false, false]);
    }
  });
});

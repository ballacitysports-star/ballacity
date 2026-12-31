import { expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  answer: null as unknown,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { getUser: async () => env.answer } },
}));

import { listMyAvailabilities } from "./availability";

it("a member who could not be looked up is not one without posts", async () => {
  const error = new Error("Failed to fetch");
  env.answer = { data: { user: null }, error };
  await expect(listMyAvailabilities()).rejects.toBe(error);
  env.answer = { data: { user: null }, error: null };
  expect(await listMyAvailabilities()).toEqual([]);
});

import { describe, expect, it, vi } from "vitest";
import { readByIds } from "./read-by-ids";

const ids = (count: number) => Array.from({ length: count }, (_, i) => `game-${i}`);
const rowsOf = async (part: string[]) => ({ data: part.map((id) => ({ id })) });

describe("readByIds", () => {
  it.each([
    [0, 0],
    [1, 1],
    [100, 1],
    [101, 2],
    [450, 5],
  ])("reads %i ids in %i request(s), each short enough for an address", async (count, requests) => {
    const read = vi.fn(rowsOf);
    await expect(readByIds(ids(count), read)).resolves.toEqual(ids(count).map((id) => ({ id })));
    expect(read).toHaveBeenCalledTimes(requests);
    expect(Math.max(0, ...read.mock.calls.map(([part]) => part.length))).toBeLessThanOrEqual(100);
  });

  it("keeps what the other parts answered when one fails", async () => {
    const read = async (part: string[]) =>
      part.includes("game-150") ? { data: null } : rowsOf(part);
    await expect(readByIds(ids(250), read)).resolves.toHaveLength(150);
  });
});

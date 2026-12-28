import { describe, expect, it } from "vitest";
import { mergeLists } from "./merge-lists";

type Entry = { name: string; level?: string | null; note?: string };
const merge = (sent: Entry[][], mine: Entry[], theirs: Entry[]) =>
  mergeLists(sent, mine, theirs, (e) => e.name);
const a = { name: "a", level: "1" };
const b = { name: "b", level: "1" };
const c = { name: "c", level: "1" };

describe("mergeLists", () => {
  it("keeps what was added, removed and changed here, and everything else as it is there", () => {
    const base = [a, b, { name: "gone here" }, { name: "gone there" }, { name: "changed there" }];
    const mine = [
      { ...a, level: "2" },
      b,
      { name: "gone there" },
      { name: "changed there" },
      { name: "new here" },
    ];
    const theirs = [c, b, a, { name: "gone here" }, { name: "changed there", level: "3" }];
    expect(merge([base], mine, theirs)).toEqual([
      { name: "a", level: "2" },
      b,
      { name: "changed there", level: "3" },
      { name: "new here" },
      c,
    ]);
  });

  it("this form's change wins over another one of the same field, and leaves the other fields", () => {
    const theirs = [{ name: "a", level: "3", note: "theirs" }];
    expect(merge([[a]], [{ name: "a", level: "2" }], theirs)).toEqual([
      { name: "a", level: "2", note: "theirs" },
    ]);
    // Emptied, and changed here while it was removed there.
    expect(merge([[a]], [{ name: "a", level: undefined }], theirs)[0]!.level).toBeUndefined();
    expect(merge([[a]], [{ name: "a" }], theirs)[0]!.level).toBeUndefined();
    expect(merge([[a]], [{ name: "a", level: "2" }], [])).toEqual([{ name: "a", level: "2" }]);
  });

  it("keeps an entry this form never knew, save after save", () => {
    const once = merge([[a]], [a, b], [a, c]);
    expect(once).toEqual([a, b, c]);
    // The form still shows only its own.
    expect(merge([[a, b]], [a], once)).toEqual([a, c]);
  });

  it("undoes what a save that was not accepted may have stored all the same", () => {
    const failed = [{ ...a, level: "2" }, b];
    expect(merge([[a], failed], [a], failed)).toEqual([a]);
    expect(merge([[a, b], [a]], [a, b], [a])).toEqual([a, b]);
  });
});

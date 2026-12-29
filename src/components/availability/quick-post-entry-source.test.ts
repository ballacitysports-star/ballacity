import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Two entries to posting whose pages have no rendered test of their own (Find players is a 1,000-line page; the full
 * form needs a dozen providers). These pin, in the source, the lines that carry change 4 there:
 *
 * - Find players opens the "I'm available" sheet by `quickPostStep`: a member who lacks only a sport and level gets
 *   the sheet (which asks for them), not the "finish your profile" dialog, and a tap while the check is still
 *   loading waits for the answer instead of refusing.
 * - The full form explains a closed gate inline, with "Complete my profile", and says exactly what is missing. Its
 *   own save stays refused: it has no level question. When the notice shows is tested with the form rendered, in
 *   PostAvailabilityDialog.notice.test.tsx; here only where it sits.
 */
const players = readFileSync("src/routes/_tabs.players.tsx", "utf8");
const dialog = readFileSync("src/components/availability/PostAvailabilityDialog.tsx", "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("Find players: Post availability", () => {
  it("decides by quickPostStep, computed at render so the effect does not run on every render", () => {
    expect(players).toContain("const postStep = quickPostStep(availGate);");
    expect(players).not.toMatch(/\[[^\]]*\bavailGate\b[^\].]*\]/);
  });

  it("a tap waits while the check loads, opens the sheet when it may, and explains otherwise", () => {
    const body = flat(players);
    expect(body).toContain(
      'const openPostFlow = () => { if (postStep === "wait") setRecheckGate(true); else if (postStep === "sheet") setQuickOpen(true); else setGateOpen(true); };',
    );
    // The answer to a tap that waited, and to "Switch to my player profile": the same decision.
    expect(body).toContain(
      'if (!recheckGate || postStep === "wait") return; setRecheckGate(false); if (postStep === "sheet") setQuickOpen(true); else setGateOpen(true); }, [recheckGate, postStep]);',
    );
  });

  it("the dialog says exactly what is missing", () => {
    expect(flat(players)).toContain("availabilityGateMessage(availGate.reason, availGate.missing)");
    expect(flat(players)).toMatch(/<AvailabilityRequiredNotice[^>]*missing=\{availGate\.missing\}/);
  });
});

describe("the full availability form", () => {
  it("explains a closed gate at the top of the form, before the first field", () => {
    const body = flat(dialog);
    const at = body.indexOf(
      "{showNotice && ( <AvailabilityRequiredNotice reason={gate.reason} missing={noticeMissing}",
    );
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(body.indexOf('<Label className="mb-2 block">Sports</Label>'));
  });

  it("a new post comes back to posting; an edited post comes back to My availability", () => {
    expect(flat(dialog)).toContain(
      'returnTo={isEdit ? "/availability" : AVAILABILITY_POST_RETURN}',
    );
  });

  it("its save is still refused without a level: the form has no level question", () => {
    expect(flat(dialog)).toContain(
      "if (!gate.loading && !gate.canPost) { toast.error(availabilityGateMessage(gate.reason, gate.missing)); return; }",
    );
  });

  // Change 5. A new post says how others will see it, at the end of the fields. An edit does not: saving an edit
  // tells the people who showed interest that the post changed, by the member's name, so "others see this post as
  // Player" would not be the whole truth there.
  it("says how others will see a new post, after the note and before the buttons, and not on an edit", () => {
    // The name is the saved one (`ownName`), never the profile's stand-in name, which may be a guess.
    const line = '{!isEdit && <SeenAsNotice context="post" name={ownName} />}';
    const body = flat(dialog);
    const at = body.indexOf(line);
    expect(at).toBeGreaterThan(-1);
    expect(body.indexOf("<SeenAsNotice", at + line.length)).toBe(-1);
    expect(body.indexOf('id="note"')).toBeLessThan(at);
    expect(at).toBeLessThan(body.indexOf("<DialogFooter>"));
  });
});

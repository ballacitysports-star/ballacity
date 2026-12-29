import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Two entries to posting whose pages have no rendered test of their own (Find players is a 1,000-line page; the full
 * form needs a dozen providers). These pin, in the source, the lines that carry change 4 there:
 *
 * - Find players answers a tap on its two post buttons with `useQuickPostFlow`, the same as Home: a member who lacks
 *   only a sport and level gets the sheet (which asks for them), not the "finish your profile" dialog, and a tap
 *   while the check is still loading waits for the answer instead of refusing. What that does is tested in
 *   availability-gate-hook.test.tsx; here, that the page uses it for both buttons, the sheet and the dialog, and
 *   shows and says the wait.
 * - The full form explains a closed gate inline, with "Complete my profile", and says exactly what is missing. Its
 *   own save stays refused: it has no level question. When the notice shows is tested with the form rendered, in
 *   PostAvailabilityDialog.notice.test.tsx; here only where it sits.
 */
const players = readFileSync("src/routes/_tabs.players.tsx", "utf8");
const dialog = readFileSync("src/components/availability/PostAvailabilityDialog.tsx", "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("Find players: Post availability", () => {
  const body = flat(players);

  it("a tap is answered by the flow it shares with Home, and by nothing of the page's own", () => {
    expect(body).toContain(
      "const { start: openPostFlow, waiting: postWaiting, sheetOpen: quickOpen, setSheetOpen: setQuickOpen, refusalOpen: gateOpen, setRefusalOpen: setGateOpen, } = useQuickPostFlow(availGate, !isParentMode);",
    );
    // Parent Mode, where the page draws neither the sheet nor the dialog, is told to the flow: it keeps nothing open
    // unseen there (what that does is tested in availability-gate-hook.test.tsx).
    expect(body).toContain("const { isParentMode } = useParentMode();");
    // The page keeps no second copy of the decision, and no state of its own for the sheet or the dialog.
    expect(players).not.toContain("quickPostStep");
    expect(players).not.toMatch(/useState[^;]*\b(quickOpen|gateOpen|postWaiting)\b/);
    expect(players).not.toMatch(/\[(quickOpen|gateOpen|postWaiting), set/);
  });

  it("both post buttons start that flow, and nothing else does", () => {
    expect(body.split("onClick={openPostFlow}")).toHaveLength(3);
    expect(body.split("openPostFlow")).toHaveLength(4);
  });

  it("the + button shows a tap that waits: busy, with a spinner in place of the plus", () => {
    expect(body).toContain(
      'onClick={openPostFlow} aria-busy={postWaiting || undefined} className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-lime-gradient text-primary-foreground glow-lime" aria-label="I\'m available: post availability" >',
    );
    // The spinner stands still for a member who asked for less motion, and is not read out: the words below are.
    expect(body).toContain(
      '{postWaiting ? ( <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden /> ) : ( <Plus className="h-5 w-5" strokeWidth={2.5} /> )}',
    );
  });

  it("the empty list's button shows it too, in its own words", () => {
    expect(body).toContain(
      'onClick={openPostFlow} aria-busy={postWaiting || undefined} className="rounded-full bg-lime-gradient text-primary-foreground" > {postWaiting ? "Checking…" : "Post availability"} </Button>',
    );
  });

  it("the wait is said for a screen reader, in a status line that is on the page before the tap", () => {
    expect(body).toContain(
      '{!isParentMode && ( <p role="status" className="sr-only"> {postWaiting ? "Checking whether you can post…" : ""} </p> )}',
    );
  });

  it("the sheet and the dialog open and close with the flow", () => {
    expect(body).toContain(
      "<Dialog open={gateOpen} onOpenChange={(o) => !o && setGateOpen(false)}>",
    );
    expect(body).toContain("<QuickAvailabilitySheet open={quickOpen} onOpenChange={setQuickOpen}");
  });

  it("a post always refreshes the list, and closes the sheet only if the opening that sent it is still on screen", () => {
    // A post that stalled can land after the member closed the sheet and opened it again for another post.
    expect(body).toContain(
      "if (stillOpen) setQuickOpen(false); setReloadTick((t) => t + 1); toast.success(",
    );
    expect(body).toContain("onPosted={(stillOpen) => {");
  });

  it("the dialog's notice is handed the check as it stands, so it follows a switch of profile", () => {
    expect(body).toContain(
      "<AvailabilityRequiredNotice reason={availGate.reason} missing={availGate.missing} />",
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

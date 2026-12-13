import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The AI disclosure on the Reels tab. Before the privacy read answered, or after it failed, the
 * acknowledgement read as never given, and acknowledging then saved the defaults over every
 * stored privacy setting (profile back to Everyone, AI analysis back on). The disclosure still
 * shows whenever the acknowledgement is not known, and the acknowledgement is written only onto
 * an answer from the read (useMyPrivacy refuses without one: src/lib/privacy.test.tsx). These read
 * the route source, as tabs-live-channels.test.ts does: the page is too large to render here.
 */
const reels = readFileSync("src/routes/_tabs.reels.tsx", "utf8");

describe("Reels tab: the AI disclosure acknowledgement", () => {
  it("shows the disclosure unless the privacy read answered with an acknowledgement", () => {
    expect(reels).toMatch(
      /if \(!privacyPrefs\?\.ai_disclosure_ack_at\) \{\s*setDisclosureOpen\(true\);\s*return;\s*\}/,
    );
  });

  it("writes the acknowledgement only onto an answer from the privacy read", () => {
    expect(reels).toMatch(
      /async function ackDisclosure\(\) \{[^}]*?if \(!privacyPrefs\) return;\s*try \{\s*await updatePrivacy\(\{ ai_disclosure_ack_at:/,
    );
  });

  it("never reads the privacy settings as the defaults", () => {
    expect(reels).not.toContain("DEFAULT_PRIVACY");
    expect(reels).toContain(
      "const { prefs: privacyPrefs, update: updatePrivacy } = useMyPrivacy();",
    );
  });
});

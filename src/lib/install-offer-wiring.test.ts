import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Where a "first success" is recorded for the Home Screen and alerts offer, read from the source: each call sits on
 * the line where the action is known to have gone through, and nowhere it would count something that did not happen.
 */
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const count = (source: string, needle: string) => source.split(needle).length - 1;

describe("first-success wiring", () => {
  it("records a join on the game page beside each join that went through, and nowhere else there", () => {
    const page = read("src/routes/games.$gameId.index.tsx");
    for (const kind of ["guardian_request", "request", "instant"]) {
      expect(page, kind).toMatch(
        new RegExp(
          `trackEvent\\("join_game", \\{ game_id: game\\.id, kind: "${kind}" \\}\\);\\s*recordFirstSuccess\\(user\\?\\.id\\);`,
        ),
      );
    }
    // Those three and the waitlist sign-up below: nowhere else on the page.
    expect(count(page, "recordFirstSuccess(")).toBe(4);
    // All three are inside the player's own join action: not the silent re-join after an approval, and not the
    // roll-back after a failed leave, which also call joinGame.
    const joinAction = page.slice(
      page.indexOf("const executeJoinAction = async"),
      page.indexOf('<div id="waitlist"'),
    );
    expect(count(joinAction, "recordFirstSuccess(")).toBe(3);
  });

  it("records a waitlist sign-up once it is saved: a spot asked for on a full game", () => {
    const page = read("src/routes/games.$gameId.index.tsx");
    expect(page).toMatch(
      /await joinWaitlist\(game\.id, name\);\s*recordFirstSuccess\(user\?\.id\);\s*toast\.success\(`You're on the \$\{name\} waitlist\.`\);/,
    );
    expect(count(page, "joinWaitlist(game.id")).toBe(1);
  });

  it("records a payment claim sent to the host, once the claim is known to be in", () => {
    // Paying the host directly and sending proof is how a spot is asked for on a paid game with no approval step.
    const pay = read("src/routes/games.$gameId.pay.tsx");
    // A claim is learned to be in by its proof form, or by the page when that form was closed or left before the
    // answer came. Each claim takes one of the two paths, and both count it.
    expect(count(pay, "recordFirstSuccess(")).toBe(2);
    const claimIsIn = pay.slice(
      pay.indexOf("const claimIsIn = ("),
      pay.indexOf("const claim = usePaymentClaimSend("),
    );
    expect(claimIsIn).toMatch(/recordFirstSuccess\(viewerId\);\s*onSubmitted\(\);/);
    const heldListing = pay.slice(pay.indexOf("useHeldPaymentClaimListing({"));
    const onListed = heldListing.slice(
      0,
      heldListing.indexOf("// Decided before any payment option"),
    );
    expect(onListed).toMatch(
      /onListed: \(row\) => \{[\s\S]*?reportPaymentClaimIn\([\s\S]*?\}\);[\s\S]*?recordFirstSuccess\(userId\);\s*if \(!row\.payment_method_id\) return;/,
    );
    // Never on a refusal or an unknown outcome: both return before claimIsIn is reached.
    const submit = pay.slice(pay.indexOf("const submitProof = async"));
    expect(submit).toMatch(
      /if \(!result \|\| result\.kind === "unconfirmed" \|\| result\.kind === "listed"\) return;\s*if \(result\.kind === "refused"\) \{[\s\S]*?return;\s*\}[\s\S]*?claimIsIn\(/,
    );
  });

  it("records a posted availability once the row is saved, and never for an edit", () => {
    const lib = read("src/lib/availability.ts");
    const create = lib.slice(
      lib.indexOf("export async function createAvailability"),
      lib.indexOf("export async function updateAvailability"),
    );
    expect(create).toMatch(/if \(error\) throw error;\s*recordFirstSuccess\(u\.user\.id\);/);
    expect(count(lib, "recordFirstSuccess(")).toBe(1);
  });

  it("records an accepted invitation only, from the list and from the game page", () => {
    for (const [path, id] of [
      ["src/components/players/GameInvitationsSection.tsx", "userId"],
      ["src/components/game-detail/GameInviteBanner.tsx", "viewerId"],
    ] as const) {
      const source = read(path);
      expect(count(source, "recordFirstSuccess("), path).toBe(1);
      const accepted = source.slice(
        source.indexOf('if (res.status === "accepted") {'),
        source.indexOf("} else if (res.status ==="),
      );
      expect(accepted, path).toContain(`recordFirstSuccess(${id});`);
    }
  });

  it("records a paid join only when the server says the player is on the roster", () => {
    const button = read("src/components/payments/PayPalCheckoutButton.tsx");
    expect(button).toContain("if (res.rostered === true) recordFirstSuccess();");
    expect(count(button, "recordFirstSuccess(")).toBe(1);
  });

  it("records a published game with the first one of a press that is live, not after the last", () => {
    const create = read("src/routes/_tabs.create.tsx");
    // Reached only once publishOnce has answered: it throws on a refusal and on an unknown outcome.
    expect(create).toMatch(
      /await publishOnce\([\s\S]*?createdCount \+= 1;\s*recordFirstSuccess\(user\.id\);/,
    );
    expect(count(create, "createdCount += 1;")).toBe(1);
    expect(count(create, "recordFirstSuccess(")).toBe(1);
  });

  it("mounts the offer in the signed-in layout beside the bottom nav, and for a signed-in member on public pages", () => {
    const root = read("src/routes/__root.tsx");
    expect(count(root, "<PwaInstallPrompt />")).toBe(2);
    expect(root).toMatch(/<BottomNav \/>\s*<PwaInstallPrompt \/>/);
    // On a public page (Reels, the safety and terms pages) it draws nothing, and still hears an install from the
    // browser's menu and an answer given in another tab. Never for a signed-out visitor.
    expect(root).toMatch(/\{user && <PwaInstallPrompt \/>\}/);
    const publicBranch = root.slice(root.indexOf("if (isPublic) {\n    return ("));
    expect(publicBranch.slice(0, publicBranch.indexOf("oauthPending"))).toContain(
      "{user && <PwaInstallPrompt />}",
    );
  });

  it("draws the offer on none of the public pages it is mounted on", async () => {
    const { installOfferPage } = await import("./install-offer");
    for (const path of ["/highlights", "/safety", "/terms", "/privacy", "/cities", "/", "/auth"]) {
      expect(installOfferPage(path), path).toBe(false);
    }
  });

  it("starts listening for Android's install prompt as the app's code loads, not when the offer is drawn", () => {
    const event = read("src/lib/install-event.ts");
    // A call at the top of the module: the event can come before any component has mounted.
    expect(event).toMatch(/^listenForInstallPrompt\(\);$/m);
    expect(event).not.toMatch(/useEffect/);
    // The offer is part of the app shell's own code, so the module loads with it on every page.
    const root = read("src/routes/__root.tsx");
    expect(root).toMatch(
      /^import \{ PwaInstallPrompt \} from "@\/components\/pwa\/PwaInstallPrompt";$/m,
    );
    expect(read("src/components/pwa/PwaInstallPrompt.tsx")).toMatch(
      /^import \{[^}]*\} from "@\/lib\/install-event";$/m,
    );
  });

  it("asks the browser from the tap itself, and waits for nothing but its answer before saying how it went", () => {
    const card = read("src/components/pwa/PwaInstallPrompt.tsx");
    const turnOn = card.slice(
      card.indexOf("const turnOn = async"),
      card.indexOf("const install = async"),
    );
    // An iPhone only shows the permission question from the tap itself: nothing is waited for before it.
    expect(turnOn.indexOf("requestPushPermission()")).toBeGreaterThan(-1);
    expect(turnOn.indexOf("await ")).toBe(turnOn.indexOf("await requestPushPermission()"));
    // And nothing after it: a wording file fetched here could hold back, or lose, what the tap came to.
    expect(turnOn.match(/await /g)).toHaveLength(1);
    expect(card).not.toMatch(/import\(/);
    expect(card).not.toMatch(/^import \{[^}]*MEMBER_PUSH_COPY[^}]*\} from/m);
    // The line goes away whatever the answer, so what it says after a failure or a closed question is its own.
    // A push service that cannot be used may leave the Alerts tab with nothing to tap: that failure has its own
    // note, which says what helps before it names the tab, and which stays up long enough to read.
    expect(turnOn).toMatch(
      /if \(answer\?\.unreachable\) \{\s*toast\.error\(COPY\.alertsBlocked, \{ duration: ALERTS_BLOCKED_NOTE_MS \}\);\s*\} else toast\.error\(COPY\.alertsFailed\);/,
    );
    expect(turnOn).toContain("toast.success(COPY.alertsOn)");
    expect(turnOn).toContain("toast(COPY.alertsDenied)");
    expect(turnOn).toContain("toast(COPY.alertsLater)");
  });

  it("gives the page room to scroll clear of the offer, from the measurement the Help button uses", () => {
    const card = read("src/components/pwa/PwaInstallPrompt.tsx");
    expect(card).toContain("ref={clearOfHelpLauncher}");
    expect(card).toContain("data-install-offer={showing}");
    const css = read("src/styles.css");
    expect(css).toMatch(
      /html:has\(\[data-install-offer\]\) \{\s*padding-bottom: var\(--help-launcher-clearance, 0px\);\s*\}/,
    );
    // The body's padding belongs to the root layout, which sets it on every page change.
    expect(card).not.toMatch(/document\.body/);
  });

  it("keeps the old card's timer, cooldown and dialog out of the component", () => {
    const card = read("src/components/pwa/PwaInstallPrompt.tsx");
    expect(card).not.toMatch(/setTimeout|COOLDOWN|pwa-dismissed-at/);
    expect(card).not.toContain('role="dialog"');
    expect(card).toContain("installOfferPage(pathname)");
  });
});

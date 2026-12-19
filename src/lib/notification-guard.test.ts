import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLIENT_NOTIFICATION_TYPES,
  appPathOf,
  guardNotificationForOther,
} from "./notification-guard";

/**
 * A notification the app writes for another member keeps the types, in-app links and lengths the app's own screens use, and
 * nothing else: no safety-looking type, no link to another site.
 */
describe("appPathOf", () => {
  it("keeps in-app paths under /games/, /messages/ and /players", () => {
    expect(appPathOf("/games/g1")).toBe("/games/g1");
    expect(appPathOf("/games/g1/pay?invite=1&from=u")).toBe("/games/g1/pay?invite=1&from=u");
    expect(appPathOf("/messages/c1")).toBe("/messages/c1");
    expect(appPathOf("/players?post=p1")).toBe("/players?post=p1");
    expect(appPathOf("https://ballacity.lovable.app/games/g1")).toBe("/games/g1");
    expect(appPathOf("https://id-preview--x.lovable.app/players?tab=mine")).toBe(
      "/players?tab=mine",
    );
    expect(appPathOf("http://localhost:8080/games/g1")).toBe("/games/g1");
  });

  it("refuses other sites, schemes and tricks", () => {
    for (const bad of [
      "https://evil.example/games/g1",
      "http://ballacity.lovable.app/games/g1",
      "//evil.example/games/g1",
      "javascript:alert(1)",
      "data:text/html,hi",
      "/\\evil.example",
      "/games/../settings",
      "/games//evil.example",
      "games/g1",
      "/settings",
      "/auth?next=https://evil.example",
      "/games/g1 onclick",
      "/games/g1\u0000x",
      "/games/g1\u007f",
      `/games/${"x".repeat(400)}`,
    ]) {
      expect(appPathOf(bad), bad).toBeNull();
    }
    expect(appPathOf(null)).toBeNull();
    expect(appPathOf("")).toBeNull();
  });
});

describe("guardNotificationForOther", () => {
  it("passes what the app's screens send, trimmed and cut to length", () => {
    const r = guardNotificationForOther({
      type: "payment_reminder",
      title: `  ${"T".repeat(200)}  `,
      body: "  Pay before Thursday  ",
      link: "/games/g1/pay",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.title).toHaveLength(120);
    expect(r.value.body).toBe("Pay before Thursday");
    expect(r.value.link).toBe("/games/g1/pay");
  });

  it("allows no link", () => {
    expect(guardNotificationForOther({ type: "message", title: "Hi", link: null })).toEqual({
      ok: true,
      value: { type: "message", title: "Hi", body: null, link: null },
    });
  });

  it("refuses safety, account, marketing and invitation types", () => {
    for (const type of [
      "safety_alert",
      "account_suspended",
      "account_warning",
      "moderation",
      "security_notice",
      "guardian_approval_needed",
      "marketing",
      "announcement",
      "game_invite",
      "availability_reconfirm",
    ]) {
      expect(guardNotificationForOther({ type, title: "x" }), type).toEqual({
        ok: false,
        code: "NOTIFICATION_TYPE_NOT_ALLOWED",
      });
    }
  });

  it("refuses a link outside the app", () => {
    expect(
      guardNotificationForOther({
        type: "message",
        title: "x",
        link: "https://evil.example/login",
      }),
    ).toEqual({ ok: false, code: "NOTIFICATION_LINK_NOT_ALLOWED" });
  });

  it("every allowed type is one a screen actually sends (no safety category among them)", () => {
    for (const t of CLIENT_NOTIFICATION_TYPES) {
      expect(t).not.toMatch(/^(safety|security|account_|moderation|report|marketing|announcement)/);
    }
  });
});

type CallSite = {
  file: string;
  /** "call": a createNotification({ … }) call; "notice": a literal built for createNotificationForUser. */
  via: "call" | "notice";
  type: string;
  link: string | null;
};

const SRC = join(__dirname, "..");
const rel = (file: string) => relative(SRC, file).split(sep).join("/");

/** The app's own source files (tests left out), as [path, text]. */
function sources() {
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        out.push([p, readFileSync(p, "utf8")]);
      }
    }
  };
  walk(SRC);
  return out;
}

/**
 * Every notification the app's own code builds, as { file, type expression, link expression }: each
 * createNotification({ … }) call, and, in a file that imports @/lib/notifications.functions, each object literal that
 * starts with user_id and carries type and link (the notices GameDayActionSheet sends through sendEach to
 * createNotificationForUser, and UnpaidPlayersPanel's payment reminders).
 */
function callSites() {
  const out: CallSite[] = [];
  const add = (file: string, via: CallSite["via"], body: string) => {
    const obj = `${body}\n`;
    const type = /\btype:\s*([^\n]+?),?\n/.exec(obj)?.[1] ?? "";
    const link = /\blink:\s*([^\n]+?),?\n/.exec(obj)?.[1] ?? null;
    out.push({ file, via, type, link });
  };
  for (const [p, src] of sources()) {
    for (const m of src.matchAll(/createNotification\(\{([\s\S]*?)\n\s*\}\)/g)) {
      add(p, "call", m[1]);
    }
    if (!/["']@\/lib\/notifications\.functions["']/.test(src)) continue;
    // A literal over several lines whose first key is user_id; a type (`user_id: string;`) does not match.
    for (const m of src.matchAll(/\{\n(\s*user_id:[^\n]*,\n[\s\S]*?)\n\s*\}/g)) {
      // Already read above as a createNotification call.
      if (src.slice(0, m.index).endsWith("createNotification(")) continue;
      if (!/\btype:/.test(m[1]) || !/\blink:/.test(m[1])) continue;
      add(p, "notice", m[1]);
    }
  }
  return out;
}

/**
 * Every place the app's code names createNotificationForUser outside its own module, comments left out, as [file, what
 * follows the name]: each import, and each call with its argument.
 */
function sendsForUser() {
  const out: [string, string][] = [];
  for (const [p, src] of sources()) {
    if (rel(p) === "lib/notifications.functions.ts") continue;
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    for (const m of code.matchAll(/\bcreateNotificationForUser\b(\([^)]*\)|[^\n]*)/g)) {
      out.push([rel(p), m[1]]);
    }
  }
  return out;
}

describe("the app's call sites stay inside the guard", () => {
  const sites = callSites();
  // the string literals a type expression can produce (not the ones it compares against)
  const literals = (expr: string) =>
    [...expr.replace(/[!=]==\s*"[^"]*"/g, "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);

  it("finds the call sites", () => {
    expect(sites.filter((s) => s.via === "call").length).toBeGreaterThanOrEqual(20);
  });

  it("finds the notices built for createNotificationForUser: the game-day sheet's two and the unpaid reminder", () => {
    expect(
      sites.filter((s) => s.via === "notice").map((s) => [rel(s.file), s.type, s.link]),
    ).toEqual([
      ["components/games/GameDayActionSheet.tsx", '"game_broadcast"', "`/games/${gameId}`"],
      ["components/games/GameDayActionSheet.tsx", '"payment_reminder"', "`/games/${gameId}/pay`"],
      [
        "components/payments/UnpaidPlayersPanel.tsx",
        '"payment_reminder"',
        "`/games/${r.gameId}/pay`",
      ],
    ]);
  });

  // Each send carries data the scan above reads. A new one is added to the scan and to this list.
  it("sends to createNotificationForUser only data the scan reads", () => {
    expect(sendsForUser()).toEqual([
      // sendEach: its notices are the game-day sheet's two, read above.
      ["components/games/GameDayActionSheet.tsx", ' } from "@/lib/notifications.functions";'],
      ["components/games/GameDayActionSheet.tsx", "({ data: n })"],
      // UnpaidPlayersPanel: one payment reminder per unpaid player, its notice read above (what follows the call is cut
      // at the first parenthesis, in its title).
      ["components/payments/UnpaidPlayersPanel.tsx", ' } from "@/lib/notifications.functions";'],
      [
        "components/payments/UnpaidPlayersPanel.tsx",
        [
          "({",
          "            data: {",
          "              user_id: id,",
          '              type: "payment_reminder",',
          "              title: `Payment reminder · ${r.title}`.slice(0, 200)",
        ].join("\n"),
      ],
      // createNotification: each createNotification({ … }) call is read above.
      ["lib/notifications.ts", ' } = await import("@/lib/notifications.functions");'],
      ["lib/notifications.ts", "({ data: input })"],
    ]);
  });

  it("every type a call site sends is allowed", () => {
    for (const s of sites) {
      // RosterPlayerRow passes a typed variable whose union is payment_verified | payment_rejected
      if (s.type === "notifyType") continue;
      const types = literals(s.type);
      expect(types.length, `${s.file}: ${s.type}`).toBeGreaterThan(0);
      for (const t of types) expect(CLIENT_NOTIFICATION_TYPES.has(t), `${s.file}: ${t}`).toBe(true);
    }
  });

  it("every link a call site sends is an allowed in-app path", () => {
    for (const s of sites) {
      expect(s.link, `${s.file}: no link`).not.toBeNull();
      // Template literals and quoted strings alike.
      const paths = [...s.link!.matchAll(/`([^`]*)`|"([^"]*)"|'([^']*)'/g)].map(
        (m) => m[1] ?? m[2] ?? m[3],
      );
      expect(paths.length, `${s.file}: ${s.link}`).toBeGreaterThan(0);
      for (const p of paths) {
        const sample = p.replace(/\$\{[^}]+\}/g, "x1");
        expect(appPathOf(sample), `${s.file}: ${p}`).not.toBeNull();
      }
    }
  });
});

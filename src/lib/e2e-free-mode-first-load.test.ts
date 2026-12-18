/**
 * A narrow pin of the source of e2e/free-mode-user-journey.spec.ts and
 * e2e/free-mode-superadmin.spec.ts, read with the TypeScript compiler API. Runs no browser.
 *
 * It pins the order these specs were written in, so a goto without its first-load wait, or a
 * /plans or /reels check without the settings wait, fails the unit tests. Statement by statement:
 * - every `await page.goto(…)` is followed by `await expectFirstLoad(page, …)`;
 * - in the journey spec, a goto to "/plans", "/reels" or the NORMAL_EXPERIENCE loop's `path` comes
 *   right after `const <id> = monetizationSettingsRead(page, <path>)`, and its first load right
 *   before `await expectMonetizationSettings(<id>, <path>)`, then on /reels the plan's free-mode
 *   line (in the loop, under `if (path === "/reels")`, so before the body is read);
 * - each spec's gotos as written, how many settings reads it starts, and NORMAL_EXPERIENCE.
 *
 * It does not prove that no check runs early: it compares neighbouring statements' text, not what
 * they do. A reviewer still reads each spec change.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const JOURNEY = "free-mode-user-journey.spec.ts";
const SUPERADMIN = "free-mode-superadmin.spec.ts";

/** Each spec's gotos (how many, and their paths as written, in order) and its settings reads. */
const WRITTEN: Record<string, { gotos: number; paths: string; settingsReads: number }> = {
  [JOURNEY]: {
    gotos: 7,
    paths: 'path "/plans" "/plans" "/reels" "/superadmin?tab=monetization" "/create" "/reels"',
    settingsReads: 5,
  },
  [SUPERADMIN]: { gotos: 2, paths: '"/superadmin" "/superadmin"', settingsReads: 0 },
};

/** The gotos that need the settings read and wait: the two pages, and the loop's variable. */
const SETTINGS_PATHS = ['"/plans"', '"/reels"', "path"];
const PLAN_SETTLED =
  "await expect(page.getByText(/^Unlimited reels · Free/)).toBeAttached({ timeout: PLAN_SETTLED_MS, });";

function parse(name: string): ts.SourceFile {
  const source = readFileSync(new URL(`../../e2e/${name}`, import.meta.url), "utf8");
  return ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
}

const nodesIn = (n: ts.Node): ts.Node[] => [n, ...n.getChildren().flatMap(nodesIn)];

/** A node's text on one line, comments inside it included. */
const flat = (n: ts.Node | undefined) => n?.getText().replace(/\s+/g, " ") ?? "(nothing)";

/** `await f(a, …);` as [f, a], or null for any other statement. */
function awaitedCall(s: ts.Statement | undefined): [string, string] | null {
  if (!s || !ts.isExpressionStatement(s) || !ts.isAwaitExpression(s.expression)) return null;
  const call = s.expression.expression;
  return ts.isCallExpression(call) ? [flat(call.expression), flat(call.arguments[0])] : null;
}

describe.each([JOURNEY, SUPERADMIN])("%s", (name) => {
  const sf = parse(name);
  const calls = nodesIn(sf).filter(ts.isCallExpression);
  const gotos = calls.filter(
    (c) => ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === "goto",
  );

  it("has the gotos and settings reads it was written with", () => {
    expect(gotos.length).toBe(WRITTEN[name]!.gotos);
    expect(gotos.map((c) => flat(c.arguments[0])).join(" ")).toBe(WRITTEN[name]!.paths);
    const reads = calls.filter((c) => flat(c.expression) === "monetizationSettingsRead");
    expect(reads.length).toBe(WRITTEN[name]!.settingsReads);
  });

  it("follows each goto with its first load, and on /plans and /reels with the settings", () => {
    for (const goto of gotos) {
      const where = `${name}:${sf.getLineAndCharacterOfPosition(goto.getStart()).line + 1}`;
      const statement = goto.parent.parent;
      const block = ts.isAwaitExpression(goto.parent) && ts.isExpressionStatement(statement);
      expect(block && ts.isBlock(statement.parent), `${where}: awaited, in a block`).toBe(true);
      expect(flat(goto.expression), where).toBe("page.goto");
      const list = (statement.parent as ts.Block).statements;
      const i = list.indexOf(statement as ts.Statement);
      const at = (k: number) => flat(list[i + k]);
      expect(awaitedCall(list[i + 1]), where).toEqual(["expectFirstLoad", "page"]);
      const path = flat(goto.arguments[0]);
      if (!SETTINGS_PATHS.includes(path)) continue;
      const read = /^const (\w+) = monetizationSettingsRead\(page, (.+)\);$/.exec(at(-1));
      expect(read?.[2], `${where}: the settings read right before the goto`).toBe(path);
      expect(at(2), where).toBe(`await expectMonetizationSettings(${read?.[1]}, ${path});`);
      if (path === '"/reels"') expect(at(3), where).toBe(PLAN_SETTLED);
      if (path !== "path") continue;
      const loop = ts.findAncestor(statement, ts.isForOfStatement);
      const loopHead = loop && `for (${flat(loop.initializer)} of ${flat(loop.expression)})`;
      expect(loopHead, where).toBe("for (const path of NORMAL_EXPERIENCE)");
      expect(at(3), where).toBe(`if (path === "/reels") { ${PLAN_SETTLED} }`);
    }
  });
});

it("visits exactly these pages in the journey's loop, from a readonly const", () => {
  const lists = nodesIn(parse(JOURNEY))
    .filter(ts.isVariableDeclaration)
    .filter((d) => flat(d.name) === "NORMAL_EXPERIENCE");
  expect(lists.map((d) => [flat(d.parent).slice(0, 6), flat(d.type)])).toEqual([
    ["const ", "readonly OwnPath[]"],
  ]);
  const init = lists[0]!.initializer!;
  expect(ts.isArrayLiteralExpression(init) && init.elements.map(flat).join(" ")).toBe(
    '"/feed" "/reels" "/plans" "/profile" "/settings"',
  );
});

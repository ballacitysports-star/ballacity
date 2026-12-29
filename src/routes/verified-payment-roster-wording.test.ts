import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The server can verify a payment and still not give the player a roster place (game full, ended or closed, a host's
 * block, a failed placement), and a host can remove a paid player. useMyFlowStatus keeps the status payment_verified
 * either way and says, in `onRoster`, whether the same answer found the player on the roster. Every screen that says
 * "You're in" for a verified payment must pass that place on; the status, data attributes, tones and actions stay as
 * they were.
 *
 * The game page, the pay page and the game card are too large to render here, so this reads their source (as a syntax
 * tree, so formatting does not matter).
 */

const sourceOf = (path: string) =>
  ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

const GAME_PAGE = sourceOf("src/routes/games.$gameId.index.tsx");
const PAY_PAGE = sourceOf("src/routes/games.$gameId.pay.tsx");
const GAME_CARD = sourceOf("src/components/GameCard.tsx");

function all<T extends ts.Node>(root: ts.Node, pick: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const visit = (n: ts.Node) => {
    if (pick(n)) out.push(n);
    n.forEachChild(visit);
  };
  visit(root);
  return out;
}

const isJsxOpening = (n: ts.Node): n is ts.JsxOpeningLikeElement =>
  ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n);

/** Every JSX element `tag` under `root`. */
function elements(root: ts.Node, tag: string): ts.JsxOpeningLikeElement[] {
  return all(root, isJsxOpening).filter((el) => el.tagName.getText() === tag);
}

/** The expression `name={...}` passes, as written (whitespace collapsed), or undefined when it is not passed. */
function attr(el: ts.JsxOpeningLikeElement, name: string): string | undefined {
  for (const a of el.attributes.properties) {
    if (!ts.isJsxAttribute(a) || a.name.getText() !== name) continue;
    const init = a.initializer;
    if (!init) return "true";
    if (ts.isStringLiteral(init)) return JSON.stringify(init.text);
    if (ts.isJsxExpression(init) && init.expression) {
      return init.expression.getText().replace(/\s+/g, " ");
    }
  }
  return undefined;
}

/** The function declaration `name`. */
function fn(sf: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const found = all(sf, ts.isFunctionDeclaration).find((f) => f.name?.text === name);
  expect(found, name).toBeDefined();
  return found!;
}

/** The names the destructuring of each useMyFlowStatus(...) call under `root` binds, by property. */
function flowStatusBindings(root: ts.Node): Record<string, string>[] {
  return all(root, ts.isVariableDeclaration)
    .filter(
      (d) =>
        !!d.initializer &&
        ts.isCallExpression(d.initializer) &&
        d.initializer.expression.getText() === "useMyFlowStatus" &&
        ts.isObjectBindingPattern(d.name),
    )
    .map((d) => {
      const out: Record<string, string> = {};
      for (const el of (d.name as ts.ObjectBindingPattern).elements) {
        const prop = (el.propertyName ?? el.name).getText();
        out[prop] = el.name.getText();
      }
      return out;
    });
}

/** The object literal property `key` under `root`, whose parent object also has every key in `siblings`. */
function entry(root: ts.Node, key: string, siblings: string[]): ts.PropertyAssignment {
  const found = all(root, ts.isPropertyAssignment).filter((p) => {
    if (p.name.getText() !== key) return false;
    const keys = (p.parent as ts.ObjectLiteralExpression).properties.map((q) => q.name?.getText());
    return siblings.every((s) => keys.includes(s));
  });
  expect(found, key).toHaveLength(1);
  return found[0]!;
}

/** The value of `name` in the object literal `obj`, as written. */
function field(obj: ts.Expression, name: string): string | undefined {
  expect(ts.isObjectLiteralExpression(obj)).toBe(true);
  const p = (obj as ts.ObjectLiteralExpression).properties.find(
    (q): q is ts.PropertyAssignment => ts.isPropertyAssignment(q) && q.name.getText() === name,
  );
  return p?.initializer.getText().replace(/\s+/g, " ");
}

describe("game page", () => {
  const page = fn(GAME_PAGE, "GameDetail");
  const flowOnRoster = () => {
    const bindings = flowStatusBindings(page);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.status).toBe("myFlowStatus");
    return bindings[0]!.onRoster;
  };

  it("reads the roster place from the same useMyFlowStatus call as the status", () => {
    expect(flowOnRoster()).toBe("flowOnRoster");
  });

  it("passes it to the Your status pill and the approval banner", () => {
    const pills = elements(page, "PlayerFlowPill");
    expect(pills).toHaveLength(1);
    expect(attr(pills[0]!, "status")).toBe("viewerFlowStatus");
    expect(attr(pills[0]!, "onRoster")).toBe("flowOnRoster");

    const banners = elements(page, "GameApprovalBanner");
    expect(banners).toHaveLength(1);
    expect(attr(banners[0]!, "myFlowStatus")).toBe("viewerFlowStatus");
    expect(attr(banners[0]!, "onRoster")).toBe("flowOnRoster");
  });

  it("words the paid status strip's verified line by the place, and keeps its data-status the status", () => {
    const verified = entry(page, "payment_verified", ["payment_pending", "payment_submitted"]);
    expect(field(verified.initializer, "text")).toBe("verifiedStatusLine(flowOnRoster)");
    expect(field(verified.initializer, "tone")).toBe('"ok"');
    const strips = all(page, isJsxOpening).filter(
      (el) => attr(el, "data-testid") === '"your-status-strip"',
    );
    expect(strips).toHaveLength(1);
    expect(attr(strips[0]!, "data-status")).toBe("viewerFlowStatus");
  });

  it("gives the Payments tab the place only when the flow status also saw the verified payment", () => {
    const panels = elements(page, "PlayerPaymentsPanel");
    expect(panels).toHaveLength(1);
    expect(attr(panels[0]!, "onRoster")).toBe(
      'viewerFlowStatus === "payment_verified" ? flowOnRoster : null',
    );
  });
});

describe("pay page", () => {
  it("the header pill passes the place from its own useMyFlowStatus call", () => {
    const header = fn(PAY_PAGE, "PayFlowPillHeader");
    const bindings = flowStatusBindings(header);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ status: "status", onRoster: "onRoster" });
    const pills = elements(header, "PlayerFlowPill");
    expect(pills).toHaveLength(1);
    expect(attr(pills[0]!, "status")).toBe("status");
    expect(attr(pills[0]!, "onRoster")).toBe("onRoster");
  });

  it("the approval indicator words the verified line by the place, with the same tone, icon and data-status", () => {
    const indicator = fn(PAY_PAGE, "PayApprovalIndicator");
    const bindings = flowStatusBindings(indicator);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ status: "status", onRoster: "onRoster" });
    const verified = entry(indicator, "payment_verified", ["payment_pending", "payment_submitted"]);
    expect(field(verified.initializer, "label")).toBe("verifiedStatusLine(onRoster)");
    expect(field(verified.initializer, "tone")).toBe('"ok"');
    expect(field(verified.initializer, "icon")).toBe('"shield"');
    const shown = all(indicator, isJsxOpening).filter(
      (el) => attr(el, "data-testid") === '"approval-status-indicator"',
    );
    expect(shown).toHaveLength(1);
    expect(attr(shown[0]!, "data-status")).toBe("status");
  });

  it('the stepper still names its steps from FLOW_META ("Paid" claims no place)', () => {
    const stepper = fn(PAY_PAGE, "PayFlowStepper");
    expect(stepper.getText()).toContain("FLOW_META[step].short");
  });

  it("after a PayPal payment, reads the flow status (and the place) of the game it paid for again at once", () => {
    // The capture may have placed the player. Without this read the header pill and the indicator wait on the
    // game_participants realtime event, which may never arrive, to stop reading "Not on the roster".
    const imported = PAY_PAGE.statements
      .filter(ts.isImportDeclaration)
      .filter((d) => (d.moduleSpecifier as ts.StringLiteral).text === "@/lib/game-flow-status")
      .flatMap((d) => {
        const named = d.importClause?.namedBindings;
        return named && ts.isNamedImports(named) ? named.elements.map((e) => e.name.text) : [];
      });
    expect(imported).toContain("refreshMyFlowStatus");

    const buttons = elements(fn(PAY_PAGE, "PayPage"), "PayPalCheckoutButton");
    expect(buttons).toHaveLength(1);
    expect(attr(buttons[0]!, "gameId")).toBe("game.id");
    const onPaid = buttons[0]!.attributes.properties.find(
      (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "onPaid",
    )?.initializer;
    expect(onPaid && ts.isJsxExpression(onPaid)).toBe(true);
    const handler = (onPaid as ts.JsxExpression).expression!;
    expect(ts.isArrowFunction(handler) && ts.isBlock(handler.body)).toBe(true);
    const body = ((handler as ts.ArrowFunction).body as ts.Block).statements;
    const text = (s: ts.Statement) => s.getText().replace(/\s+/g, " ");
    const paidGame = body.findIndex((s) => text(s) === "const paidGame = game.id;");
    const refresh = body.findIndex((s) => text(s) === "refreshMyFlowStatus(paidGame);");
    const reads = body.findIndex(ts.isTryStatement);
    // A statement of the handler itself, so it always runs: after paidGame is set, before the payments and roster
    // reads are awaited.
    expect(paidGame).toBeGreaterThanOrEqual(0);
    expect(refresh).toBeGreaterThan(paidGame);
    expect(reads).toBeGreaterThan(refresh);
    expect(text(body[reads]!)).toContain("reloadRoster()");
  });
});

describe("game card", () => {
  it("passes the place from the same useMyFlowStatus call to its short pill", () => {
    const card = fn(GAME_CARD, "GameCard");
    const bindings = flowStatusBindings(card);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ status: "flowStatus", onRoster: "flowOnRoster" });
    const pills = elements(card, "PlayerFlowPill");
    expect(pills).toHaveLength(1);
    expect(attr(pills[0]!, "status")).toBe("flowStatus");
    expect(attr(pills[0]!, "onRoster")).toBe("flowOnRoster");
    expect(attr(pills[0]!, "short")).toBe("true");
  });
});

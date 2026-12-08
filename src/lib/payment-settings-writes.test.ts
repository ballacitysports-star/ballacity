import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_CONTENT_COLUMNS } from "@/lib/payments";

/**
 * A host's payment settings are written only by saveGamePaymentSettingsIfUnchanged (src/lib/payments.ts), which writes
 * only over the row its caller read. upsertGamePaymentSettings wrote over whatever was stored, so settings saved on
 * another tab or device were lost. This keeps any other write to the table, and the upsert, from coming back.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const files = sourceFiles("src").map((path) => ({ path, text: readFileSync(path, "utf8") }));

describe("writes to game_payment_settings", () => {
  it("are made only in src/lib/payments.ts, as one update and one insert", () => {
    const writes = files.flatMap(({ path, text }) =>
      [
        ...text.matchAll(/from\("game_payment_settings"\)\s*\.(insert|update|upsert|delete)\(/g),
      ].map((m) => `${path}:${m[1]}`),
    );
    expect(writes.sort()).toEqual(["src/lib/payments.ts:insert", "src/lib/payments.ts:update"]);
  });

  it("never use the old upsert", () => {
    const users = files.filter(({ text }) => text.includes("upsertGamePaymentSettings"));
    expect(users.map((f) => f.path)).toEqual([]);
  });
});

describe("the columns a save compares and hands back", () => {
  it("are every column of the table: its content, plus the row's id and timestamps", () => {
    // A column the save did not name would be missing from the row it hands back, and a change to it would not count
    // as the settings changing. src/integrations/supabase/types.ts is generated from the database.
    const types = readFileSync("src/integrations/supabase/types.ts", "utf8");
    const row = types.match(/ {6}game_payment_settings: \{\n {8}Row: \{\n([\s\S]*?)\n {8}\}/);
    expect(row).not.toBeNull();
    const columns = [...row![1].matchAll(/^ {10}(\w+):/gm)].map((m) => m[1]).sort();
    expect([...SETTINGS_CONTENT_COLUMNS, "id", "created_at", "updated_at"].sort()).toEqual(columns);
  });
});

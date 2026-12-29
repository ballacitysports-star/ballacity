import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { manualChunks } from "./manual-chunks";

const nm = (pkg: string, file = "index.js") => `/repo/node_modules/${pkg}/dist/${file}`;

describe("manualChunks", () => {
  it("leaves app code and unlisted libraries to Rollup", () => {
    expect(manualChunks("/repo/src/routes/__root.tsx")).toBeUndefined();
    expect(manualChunks(nm("react-dom"))).toBeUndefined();
    expect(manualChunks(nm("@tanstack/react-router"))).toBeUndefined();
  });

  it("leaves the small helpers the app shell uses to Rollup", () => {
    // clsx sits behind cn(), so every page uses it. Left to Rollup it travels with cn() in the
    // entry; in a chunk of its own it was one more file, and more bytes, before first paint.
    for (const pkg of ["clsx", "tailwind-merge", "class-variance-authority"]) {
      expect(manualChunks(nm(pkg))).toBeUndefined();
    }
    // Only the Stripe checkout needs this one, so no other page should download it.
    expect(manualChunks(nm("prop-types"))).toBeUndefined();
  });

  it("does not mistake look-alike package names for the libraries it splits out", () => {
    expect(manualChunks(nm("zod-to-json-schema"))).toBeUndefined();
    expect(manualChunks(nm("date-fns-tz"))).toBeUndefined();
  });

  it("splits the heavy libraries out of the entry", () => {
    expect(manualChunks(nm("zod"))).toBe("vendor-zod");
    expect(manualChunks(nm("@supabase/storage-js"))).toBe("vendor-supabase-extras");
    expect(manualChunks(nm("@radix-ui/react-dialog"))).toBe("vendor-ui");
    expect(manualChunks(nm("date-fns"))).toBe("vendor-forms");
  });

  it("handles Windows-style paths", () => {
    expect(manualChunks("C:\\repo\\node_modules\\zod\\index.js")).toBe("vendor-zod");
    expect(manualChunks("C:\\repo\\node_modules\\vaul\\dist\\index.mjs")).toBe("vendor-ui");
  });

  it("leaves framer-motion to Rollup, so the app shell does not download the animation engine", () => {
    // As one forced chunk, every page loaded all of framer-motion (47 kB gzip) before first
    // paint, because the shell imports MotionConfig. Left to Rollup, the shell keeps only the
    // small config modules and the engine travels with the routes that animate (P3-4).
    for (const pkg of ["framer-motion", "motion-dom", "motion-utils"]) {
      expect(manualChunks(nm(pkg))).toBeUndefined();
    }
  });

  it("keeps the shell's framer-motion use to MotionConfig", () => {
    const root = readFileSync("src/routes/__root.tsx", "utf8");
    expect(root.match(/import \{([^}]*)\} from "framer-motion"/)?.[1].trim()).toBe("MotionConfig");
    // The swipe wrapper around every page animates with CSS, not framer-motion.
    expect(readFileSync("src/components/navigation/SwipeNavigator.tsx", "utf8")).not.toMatch(
      /from "framer-motion"/,
    );
  });
});

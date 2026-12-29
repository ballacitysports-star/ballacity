/**
 * Rollup `manualChunks` for the client build: splits large third-party
 * libraries out of the shared entry chunk so the first paint of / and /profile
 * only downloads what it needs, and heavy libs used by a subset of routes load
 * on demand (and cache separately).
 *
 * A forced chunk also takes in what its libraries depend on. So don't add a rule
 * for a library that shares a small helper with the app shell: a rule for the
 * charts library took clsx (behind cn(), so on every page) into the charts
 * chunk, and every page then downloaded the charts.
 *
 * Kept out of vite.config.ts so the rules can be tested: a wrong rule silently
 * makes the entry download a heavy chunk on every page.
 */
export function manualChunks(id: string): string | undefined {
  if (!id.includes("node_modules")) return;
  // framer-motion is deliberately not forced into one chunk: the shell imports MotionConfig,
  // so a single "vendor-motion" chunk put the whole animation engine (47 kB gzip) on every
  // first paint. Left to Rollup, the shell keeps only the config modules (P3-4).
  if (/[\\/]node_modules[\\/]zod[\\/]/.test(id)) return "vendor-zod";
  if (/[\\/]node_modules[\\/]@supabase[\\/](realtime-js|storage-js|functions-js|phoenix)/.test(id))
    return "vendor-supabase-extras";
  if (/[\\/]node_modules[\\/](@radix-ui|@floating-ui|cmdk|embla-carousel|vaul)[\\/]/.test(id))
    return "vendor-ui";
  if (/[\\/]node_modules[\\/](date-fns|react-hook-form|@hookform)[\\/]/.test(id))
    return "vendor-forms";
  return;
}

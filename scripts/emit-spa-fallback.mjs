import fs from "node:fs";
import path from "node:path";

/**
 * A second copy of the shell, named the way error-page hosts look it up.
 *
 * The SPA router in `src/app.tsx` keeps its routes in the fragment (`#/events/<id>`) precisely
 * because the published host was measured and does not rewrite paths: with `spa` requested on both
 * `prepare_site` calls, a cold `GET /leaderboard` still returned `404` with an empty body — no
 * document, so nothing client-side could recover the link. (The same host does serve the shell for
 * a path that ends in a slash, which is why the workbench registers `/leaderboard/`; a shared link
 * cannot rely on that, because a person pasting a route almost never adds the slash.)
 * A copy of `index.html` at `404.html` is
 * the same request expressed inside the artifact for hosts that key their error page off a file:
 * on the measured host it is inert (`/404.html` is simply reachable, and never served as an error),
 * elsewhere it turns a cold deep link into the app shell.
 *
 * The copy is byte-identical on purpose: it references the hashed entry bundle, so it cannot drift
 * from the build it was generated with.
 */
export function emitSpaFallback(outDir) {
  const index = path.join(outDir, "index.html");
  if (!fs.existsSync(index)) return false;
  fs.copyFileSync(index, path.join(outDir, "404.html"));
  return true;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/emit-spa-fallback.mjs")) {
  const outDir = path.resolve(process.argv[2] ?? "dist");
  const done = emitSpaFallback(outDir);
  console.log(done ? `spa fallback written to ${path.join(outDir, "404.html")}` : `no index.html in ${outDir}; nothing to copy`);
  if (!done) process.exitCode = 1;
}

// Run after npm run build. Reuse the Pages WASM engine at its original URL.
import { build, open } from "./dist/index.js";
import { build as bundle } from "esbuild";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { line, seed } from "../../docs/clinic/data.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, "../../docs/clinic");
await bundle({
  entryPoints: [join(root, "src/index.js")],
  format: "esm",
  bundle: true,
  minify: true,
  external: ["node:*", "./sqlite.mjs", "./node-sync-xhr.js"],
  plugins: [
    {
      name: "pages-engine",
      setup(b) {
        b.onResolve({ filter: /rete_wasm\.js$/ }, () => ({ path: "../engine/rete_wasm.js", external: true }));
      },
    },
  ],
  outfile: join(out, "index.js"),
});
for (const name of ["sqlite.mjs", "sqlite3-opfs-async-proxy.js"]) {
  await bundle({
    entryPoints: [join(root, "dist", name)],
    outfile: join(out, name),
    legalComments: "inline",
    minify: true,
  });
}
for (const name of ["local-worker.js", "sqlite3.wasm", "sqlite-LICENSE.md"]) {
  copyFileSync(join(root, "dist", name), join(out, name));
}
// WASM embeds a build time. Keep the existing file when its facts match.
const file = join(out, "clover.rete");
const original = [];
if (existsSync(file)) {
  const graph = await open(readFileSync(file));
  for await (const quad of graph.dump({ raw: true })) original.push(line(quad));
}
if (original.sort().join("\n") !== seed.trim().split("\n").sort().join("\n")) {
  writeFileSync(file, await build(seed, "nt"));
}

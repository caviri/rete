// Puts the rete-graph that clients/js packed (`npm run build && npm pack`
// there first) into node_modules, so the tests run against the engine built
// from this checkout.
//
// rete-graph is a peer dependency, kept out of package-lock.json so the
// lockfile never names a version that is not on npm yet (the two packages
// are released from the same tag). npm will not install a peer from a
// tarball here, and `npm ci` removes it again, so this unpacks it: it has no
// runtime dependencies of its own.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tarball = fileURLToPath(new URL(`../../js/rete-graph-${version}.tgz`, import.meta.url));
const target = fileURLToPath(new URL("../node_modules/rete-graph", import.meta.url));
if (!existsSync(tarball)) {
  console.error(`missing ${tarball}: run \`npm run build && npm pack\` in clients/js first`);
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
execFileSync("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"], { stdio: "inherit" });
console.log(`rete-graph ${version} from ${tarball}`);

// Pieces that need no engine: term parsing, the source test, the package manifest.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import comunica from "../lib/index.js";
import terms from "../lib/terms.js";

const { looksLikeRete } = comunica;
const { splitTripleTerm } = terms;

test("triple terms split into their three tokens", () => {
  assert.deepEqual(splitTripleTerm("<<( <urn:a> <urn:b> <urn:c> )>>"), ["<urn:a>", "<urn:b>", "<urn:c>"]);
  assert.deepEqual(splitTripleTerm("<< <urn:a> <urn:b> \"x y\"@en >>"), ["<urn:a>", "<urn:b>", "\"x y\"@en"]);
  assert.deepEqual(
    splitTripleTerm("<<( <<( <urn:a> <urn:b> <urn:c> )>> <urn:d> \"q \\\" r\" )>>"),
    ["<<( <urn:a> <urn:b> <urn:c> )>>", "<urn:d>", "\"q \\\" r\""],
  );
  assert.deepEqual(
    splitTripleTerm("<<( <urn:a> <urn:b> <<( <urn:c> <urn:d> \"e f\" )>> )>>"),
    ["<urn:a>", "<urn:b>", "<<( <urn:c> <urn:d> \"e f\" )>>"],
  );
  // The form rete-graph prints: no spaces inside the brackets.
  assert.deepEqual(splitTripleTerm("<<<urn:a> <urn:b> <urn:c>>>"), ["<urn:a>", "<urn:b>", "<urn:c>"]);
  assert.deepEqual(
    splitTripleTerm("<<<<<urn:a> <urn:b> <urn:c>>> <urn:d> <<<urn:e> <urn:f> \"g >> h\">>>>"),
    ["<<<urn:a> <urn:b> <urn:c>>>", "<urn:d>", "<<<urn:e> <urn:f> \"g >> h\">>"],
  );
});

test("which sources the actor claims without a type", () => {
  assert.ok(looksLikeRete("https://example.org/data/x.rete"));
  assert.ok(looksLikeRete("https://example.org/x.RETE?download=1"));
  assert.ok(looksLikeRete("file:///tmp/x.rete"));
  assert.ok(looksLikeRete("/tmp/x.rete"));
  assert.ok(looksLikeRete("C:\\data\\x.rete"));
  assert.ok(!looksLikeRete("https://example.org/x.rete.ttl"));
  assert.ok(!looksLikeRete("https://example.org/sparql"));
  assert.ok(!looksLikeRete("https://example.org/?file=x.rete"));
});

test("every package the engine and lib require is a dependency", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const declared = new Set([...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies)]);
  const files = [
    new URL("../engine-default.js", import.meta.url),
    new URL("../bin/query.js", import.meta.url),
    ...readdirSync(new URL("../lib/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => new URL(`../lib/${f}`, import.meta.url)),
  ];
  const missing = new Set();
  for (const file of files) {
    for (const [, name] of readFileSync(file, "utf8").matchAll(/require\(["']([^"'./][^"']*)["']\)/gu)) {
      const root = name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0];
      if (!root.startsWith("node:") && !declared.has(root)) {
        missing.add(root);
      }
    }
  }
  assert.deepEqual([...missing], [], "add these to dependencies");
});

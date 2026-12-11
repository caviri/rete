// node --test scripts/tests/atomic_write.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { copyFileAtomic, replaceFile, writeFileAtomic } from "../atomic_write.mjs";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
const left = (d) => fs.readdirSync(d).sort();

// A file system whose rename fails `fail` times with `code`, then works.
function flaky(code, fail) {
  let calls = 0;
  return {
    calls: () => calls,
    renameSync(from, to) {
      if (++calls <= fail) throw Object.assign(new Error(`${code}: rename`), { code });
      fs.renameSync(from, to);
    },
    rmSync: fs.rmSync,
  };
}

test("a new file is written and no temporary file stays", () => {
  const d = dir();
  writeFileAtomic(path.join(d, "a.bin"), Buffer.from([1, 2, 3]));
  assert.deepEqual(fs.readFileSync(path.join(d, "a.bin")), Buffer.from([1, 2, 3]));
  assert.deepEqual(left(d), ["a.bin"]);
});

test("the bytes are the bytes, for text and for a copy", () => {
  const d = dir();
  const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) & 255));
  fs.writeFileSync(path.join(d, "src.wasm"), bytes);
  copyFileAtomic(path.join(d, "src.wasm"), path.join(d, "out.wasm"));
  assert.ok(fs.readFileSync(path.join(d, "out.wasm")).equals(bytes));
  writeFileAtomic(path.join(d, "g.js"), "export const x = 1;\n");
  assert.equal(fs.readFileSync(path.join(d, "g.js"), "utf8"), "export const x = 1;\n");
});

test("an existing file is replaced whole", () => {
  const d = dir();
  fs.writeFileSync(path.join(d, "a"), "old and longer than the new one");
  writeFileAtomic(path.join(d, "a"), "new");
  assert.equal(fs.readFileSync(path.join(d, "a"), "utf8"), "new");
  assert.deepEqual(left(d), ["a"]);
});

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`${code} on the rename is retried`, () => {
    const d = dir();
    fs.writeFileSync(path.join(d, "a"), "old");
    const fsys = flaky(code, 3);
    writeFileAtomic(path.join(d, "a"), "new", { fsys, delayMs: 1 });
    assert.equal(fsys.calls(), 4);
    assert.equal(fs.readFileSync(path.join(d, "a"), "utf8"), "new");
    assert.deepEqual(left(d), ["a"]);
  });
}

test("a rename that never works leaves the old file in place and throws", () => {
  const d = dir();
  fs.writeFileSync(path.join(d, "a"), "old");
  const fsys = flaky("EPERM", 1000);
  assert.throws(
    () => writeFileAtomic(path.join(d, "a"), "new", { fsys, attempts: 4, delayMs: 1 }),
    (e) => e.code === "EPERM" && /4 attempts; the old file is untouched/.test(e.message),
  );
  assert.equal(fsys.calls(), 4, "bounded");
  assert.equal(fs.readFileSync(path.join(d, "a"), "utf8"), "old", "never missing");
  assert.deepEqual(left(d), ["a"], "the temporary file is gone");
});

test("another error is not retried", () => {
  const d = dir();
  const fsys = flaky("ENOSPC", 1000);
  assert.throws(() => writeFileAtomic(path.join(d, "a"), "x", { fsys, delayMs: 1 }), /ENOSPC/);
  assert.equal(fsys.calls(), 1);
  assert.deepEqual(left(d), []);
});

test("a failure while writing the temporary file leaves the destination alone", () => {
  const d = dir();
  fs.writeFileSync(path.join(d, "a"), "old");
  assert.throws(() => copyFileAtomic(path.join(d, "missing"), path.join(d, "a")), /ENOENT/);
  assert.equal(fs.readFileSync(path.join(d, "a"), "utf8"), "old");
  assert.deepEqual(left(d), ["a"]);
});

test("replaceFile hands the fill callback a name in the destination's directory", () => {
  const d = dir();
  let seen;
  replaceFile(path.join(d, "a"), (tmp) => {
    seen = tmp;
    fs.writeFileSync(tmp, "x");
  });
  assert.equal(path.dirname(seen), d);
  assert.notEqual(path.basename(seen), "a");
});

// Replace a file without ever leaving it missing.
//
// Write the new bytes to a temporary name in the same directory, then rename it
// over the destination. A rename that fails with EPERM, EBUSY or EACCES (what a
// Windows bind mount under Docker Desktop answers while another process, an
// indexer or a virus scanner, holds the old file for a moment) is tried again a
// few times, a few tens of milliseconds apart, then given up with the error.
// Until the rename succeeds the destination is the old file, whole; the
// temporary file is removed on every path out.
import fs from "node:fs";
import path from "node:path";

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// `fsys` is a test seam: any object with the three calls used here.
export function replaceFile(dest, fill, { attempts = 8, delayMs = 40, fsys = fs } = {}) {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.tmp`);
  try {
    fill(tmp);
    for (let attempt = 1; ; attempt++) {
      try {
        fsys.renameSync(tmp, dest);
        return;
      } catch (e) {
        if (!TRANSIENT.has(e.code) || attempt >= attempts) {
          e.message = `${e.message} (replacing ${dest}: ${attempt} attempt${attempt === 1 ? "" : "s"}; the old file is untouched)`;
          throw e;
        }
        pause(delayMs * attempt);
      }
    }
  } finally {
    fsys.rmSync(tmp, { force: true });
  }
}

export function writeFileAtomic(dest, data, opts) {
  replaceFile(dest, (tmp) => fs.writeFileSync(tmp, data), opts);
}

export function copyFileAtomic(src, dest, opts) {
  replaceFile(dest, (tmp) => fs.copyFileSync(src, tmp), opts);
}

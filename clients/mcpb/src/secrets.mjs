// The keys the user gave the extension: seal keys for sealed values
// (`rete build --seal-key`), age identities and a passphrase for encrypted
// files (`.rete.age`). They come from the extension's settings (manifest.json
// `user_config`), which Claude Desktop hands to this process as environment
// variables, so none of them is on a command line where `ps` would show it.
//
//   RETE_SEAL_KEY_FILE      a file of seal keys, one per line: 64 hex characters
//                           (`rete keygen --seal` writes one); blank lines and
//                           lines starting with # are skipped
//   RETE_AGE_IDENTITY_FILE  an age identity file (`rete keygen --age`, or age-keygen)
//   RETE_AGE_PASSPHRASE     the passphrase of a file encrypted to one
//
// By hand a variable may name several files, separated like RETE_GRAPH_DIRS.
// Every graph the extension opens, on the server and in each query worker, is
// opened with them (rete-graph's open({ keys, identity, passphrase })), so a
// key belongs to the graphs it opens and to nothing else.
//
// What never leaves this module: the key material. Nothing here is logged, and
// scrub() removes it from any text that is about to reach the model or stderr —
// an engine message names a key's id, not the key, but a message that did
// carry one must not be able to get out.
import { readFileSync } from "node:fs";
import { delimiter } from "node:path";

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const AGE_KEY = /AGE-SECRET-KEY-1[0-9A-Z]+/gi;

// A setting the user left empty arrives as ""; one a host did not substitute, as its template.
const unset = (s) => !s || s.startsWith("${");

/** The files a setting names, or none. */
const fileList = (value) => (value ?? "").split(delimiter).map((s) => s.trim()).filter((s) => !unset(s));

/**
 * Read the settings from an environment. Returns what `open()` takes, plus
 * `problems` (messages that name a file and a line, never a secret) and
 * `summary` (counts, for the start-up line).
 */
export function loadSecrets(env = process.env) {
  const problems = [];
  const keys = [];
  for (const file of fileList(env.RETE_SEAL_KEY_FILE)) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      problems.push(`seal key file ${file} cannot be read (${error.code ?? "error"})`);
      continue;
    }
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      if (HEX_KEY.test(line)) keys.push(line.toLowerCase());
      else problems.push(`seal key file ${file}, line ${i + 1}: a seal key is 64 hex characters`);
    });
  }
  const identity = [];
  for (const file of fileList(env.RETE_AGE_IDENTITY_FILE)) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      problems.push(`age identity file ${file} cannot be read (${error.code ?? "error"})`);
      continue;
    }
    if (!/AGE-SECRET-KEY-1/i.test(text)) {
      problems.push(`age identity file ${file} holds no AGE-SECRET-KEY-1... line`);
      continue;
    }
    identity.push(text);
  }
  const passphrase = unset(env.RETE_AGE_PASSPHRASE) ? undefined : env.RETE_AGE_PASSPHRASE;
  return {
    keys: [...new Set(keys)],
    identity,
    passphrase,
    problems,
    summary: `${new Set(keys).size} seal key(s), ${identity.length} age identity file(s), passphrase ${passphrase ? "set" : "not set"}`,
  };
}

let held;
const secrets = () => (held ??= loadSecrets());

/** The options every open() of this extension passes: `{ keys, identity, passphrase }`, left out when empty. */
export function openOptions() {
  const { keys, identity, passphrase } = secrets();
  const options = {};
  if (keys.length) options.keys = keys;
  if (identity.length) options.identity = identity;
  if (passphrase) options.passphrase = passphrase;
  return options;
}

/** The problems found reading the settings, for the start-up log. */
export const secretProblems = () => secrets().problems;

/** Counts of what was given, for the start-up log. */
export const secretSummary = () => secrets().summary;

/** Remove every secret from `text`: the keys, the passphrase, anything shaped like an age identity. */
export function scrub(text) {
  let out = String(text ?? "");
  const { keys, identity, passphrase } = secrets();
  for (const key of keys) out = out.split(key).join("[seal key]");
  for (const file of identity) {
    for (const found of file.match(AGE_KEY) ?? []) out = out.split(found).join("[age identity]");
  }
  if (passphrase && passphrase.length >= 4) out = out.split(passphrase).join("[passphrase]");
  return out.replace(AGE_KEY, "[age identity]").replace(/\b[0-9a-f]{64}\b/gi, (m) => (keys.includes(m.toLowerCase()) ? "[seal key]" : m));
}

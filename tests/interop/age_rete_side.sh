#!/usr/bin/env bash
# The rete half of tests/interop/age.sh — everything that runs INSIDE the
# repo's dev container.
#
#   bash tests/interop/age_rete_side.sh prepare   # build, make keys, encrypt with rete
#   bash tests/interop/age_rete_side.sh read      # read what the real `age` made
#
# Files and the output of every command land in dev/interop-age/, so the
# assertions in age.sh read evidence instead of re-running anything.
set -u

STAGE="${1:-prepare}"
cd "$(dirname "$0")/../.." || exit 2
ROOT="$PWD"
BIN="${CARGO_TARGET_DIR:-$ROOT/target}/release/rete"
OUT="$ROOT/dev/interop-age"
mkdir -p "$OUT"

cargo build --release -q -p rete-cli || exit 90
cd "$OUT" || exit 2

# The passphrase is TEST data. It is read from the environment, never a flag.
export RETE_AGE_PASSPHRASE="interop test passphrase"

# run NAME -- CMD...  ->  NAME.out, NAME.err, NAME.code
run() {
  local name="$1"; shift; [ "$1" = "--" ] && shift
  "$@" >"$name.out" 2>"$name.err"
  echo $? >"$name.code"
}

# Queries whose answers must not depend on whether the file was encrypted.
QUERY_COUNT='SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }'
QUERY_ONE='SELECT ?o WHERE { <http://example.test/s17> <http://example.test/p3> ?o }'
QUERY_TEXT='SELECT ?s WHERE { ?s <http://example.test/p2> ?o . FILTER(CONTAINS(?o, "value 1234 ")) } ORDER BY ?s'

case "$STAGE" in
  prepare)
    # Enough text for a .rete of several 64 KiB chunks.
    awk 'BEGIN {
      for (i = 0; i < 12000; i++) {
        printf "<http://example.test/s%d> <http://example.test/p%d> \"value %d lorem ipsum dolor sit amet lorem ipsum dolor sit amet %d\" .\n", i, i % 7, i, i
        printf "<http://example.test/s%d> <http://example.test/next> <http://example.test/s%d> .\n", i, (i * 13 + 5) % 12000
      }
    }' >data.nt
    run build_plain -- "$BIN" build data.nt -o plain.rete --no-pyramid
    run keygen -- "$BIN" keygen --age
    cp keygen.out id.txt
    grep '^# public key: ' id.txt | sed 's/^# public key: //' >recipient.txt
    REC="$(cat recipient.txt)"

    # rete writes, age reads (the age side runs after this stage).
    run encrypt_x25519 -- "$BIN" encrypt plain.rete -r "$REC" -o rete-x25519.rete.age
    run encrypt_pass -- "$BIN" encrypt plain.rete --passphrase-env RETE_AGE_PASSPHRASE -o rete-pass.rete.age
    run build_encrypted -- "$BIN" build data.nt -o rete-built.rete.age --encrypt-to "$REC" --no-pyramid
    run build_encrypted_pass -- "$BIN" build data.nt -o rete-built-pass.rete.age \
      --encrypt-passphrase-env RETE_AGE_PASSPHRASE --no-pyramid
    # What rete itself decrypts, to compare with `age -d` of the same files.
    run decrypt_built -- "$BIN" decrypt rete-built.rete.age --identity id.txt -o rete-built.dec
    run decrypt_built_pass -- "$BIN" decrypt rete-built-pass.rete.age \
      --passphrase-env RETE_AGE_PASSPHRASE -o rete-built-pass.dec
    ;;

  read)
    # Files made by the real age: age-x25519.rete.age and age-pass.rete.age.
    for f in plain age-x25519 age-pass; do
      src="$f.rete"; [ "$f" != plain ] && src="$f.rete.age"
      run "q_count_$f" -- "$BIN" sparql "$src" "$QUERY_COUNT" --json --identity id.txt --passphrase-env RETE_AGE_PASSPHRASE
      run "q_one_$f"   -- "$BIN" sparql "$src" "$QUERY_ONE" --json --identity id.txt --passphrase-env RETE_AGE_PASSPHRASE
      run "q_text_$f"  -- "$BIN" sparql "$src" "$QUERY_TEXT" --json --identity id.txt --passphrase-env RETE_AGE_PASSPHRASE
    done
    # The same files through the lazy, ranged open (a small file is read whole otherwise).
    for f in age-x25519 age-pass; do
      RETE_LOCAL_LAZY_ABOVE_MB=0 run "lazy_text_$f" -- "$BIN" sparql "$f.rete.age" "$QUERY_TEXT" --json \
        --identity id.txt --passphrase-env RETE_AGE_PASSPHRASE
    done
    run decrypt_age_x25519 -- "$BIN" decrypt age-x25519.rete.age --identity id.txt -o age-x25519.dec
    run decrypt_age_pass -- "$BIN" decrypt age-pass.rete.age --passphrase-env RETE_AGE_PASSPHRASE -o age-pass.dec
    # A wrong key must fail, by name.
    run wrong_key -- "$BIN" sparql age-x25519.rete.age "$QUERY_COUNT"
    ;;
esac
exit 0

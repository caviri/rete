#!/usr/bin/env bash
# Prove — against the REAL `age`, in Docker — that a `.rete.age` is an ordinary
# age v1 file, in both directions:
#
#     bash tests/interop/age.sh
#
#   rete writes, age reads   `rete encrypt`, `rete build --encrypt-to` and the
#                            passphrase forms: `age -d` must give the .rete back
#                            byte for byte.
#   age writes, rete reads   `age -r` and `age -p`: rete must answer the same
#                            queries as on the plain file, by the ranged and the
#                            whole-file open, and `rete decrypt` must give the
#                            plain file back byte for byte.
#
# NOT part of `tests/gate/gate.sh`; like tests/interop/oxigraph.sh it pulls a
# third-party image and sits in the opt-in tier (CI's `interop` job runs it).
#
# Everything runs in containers: the rete side in the repo's dev image, the age
# side in a pinned Debian image with Debian's `age` installed on the fly.
# Nothing is installed on the host. The keys and the passphrase are throwaway
# test data, generated here.
#
# Environment:
#   RETE_AGE_IMAGE   default debian:12-slim (age 1.1.1 from apt)
#   RETE_DEV_RUN     how to launch the dev container. Default
#                    `docker compose run --rm -T dev`; CI passes a
#                    `docker run ... <pinned image>` instead.

# NOT `set -e`: some assertions are commands that MUST fail.
set -uo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

ROOT="$(git rev-parse --show-toplevel)"
WORK="$ROOT/dev/interop-age"
AGE_IMAGE="${RETE_AGE_IMAGE:-debian:12-slim}"
DEV_RUN="${RETE_DEV_RUN:-docker compose run --rm -T dev}"

fails=0
pass() { printf '  ok   %s\n' "$1"; }
fail() {
  printf '  FAIL %s\n' "$1"
  [ $# -gt 1 ] && printf '%s\n' "$2" | sed 's/^/         /' | head -12
  fails=$((fails + 1))
}
# assert_eq NAME EXPECTED ACTUAL
assert_eq() {
  if [ "$2" = "$3" ]; then pass "$1 [$3]"; else fail "$1" "expected [$2], got [$3]"; fi
}
# assert_same NAME FILE_A FILE_B — byte for byte
assert_same() {
  if cmp -s "$2" "$3"; then pass "$1"; else fail "$1" "$2 and $3 differ"; fi
}
# assert_grep NAME PATTERN FILE
assert_grep() {
  if [ -f "$3" ] && grep -qE "$2" "$3"; then pass "$1"; else
    fail "$1" "no /$2/ in $3: $(head -5 "$3" 2>/dev/null)"
  fi
}

# --- preflight ---------------------------------------------------------------
if ! docker info >/dev/null 2>&1; then
  echo "docker is not answering — start it and re-run; this check needs two containers." >&2
  exit 2
fi
if ! docker pull -q "$AGE_IMAGE" >/dev/null 2>&1; then
  echo "could not pull $AGE_IMAGE" >&2
  exit 2
fi

rm -rf "$WORK"
mkdir -p "$WORK"

# The age side. `age -p` reads its passphrase from a terminal, so it runs under
# util-linux `script`, which gives it a pty and feeds the passphrase twice.
# The passphrase here is the same TEST value age_rete_side.sh exports.
age_side() {
  docker run --rm --name rete-age-interop-age -v "$WORK:/data" -w /data "$AGE_IMAGE" bash -c '
    set -u
    apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq age >/dev/null 2>&1 || exit 90
    PASS="interop test passphrase"
    '"$1"
}

# --- rete writes -------------------------------------------------------------
echo "== rete side: build, keys, encrypt (dev container) =="
# shellcheck disable=SC2086
$DEV_RUN bash tests/interop/age_rete_side.sh prepare
code=$?
echo "  (dev container exit $code)"
if [ $code -ne 0 ]; then
  echo "the rete side did not run; aborting" >&2
  exit $code
fi
cd "$WORK" || exit 2

for n in build_plain keygen encrypt_x25519 encrypt_pass build_encrypted build_encrypted_pass \
  decrypt_built decrypt_built_pass; do
  assert_eq "rete: $n" 0 "$(cat "$n.code" 2>/dev/null || echo 99)"
done
assert_grep "the identity file is age-keygen's format" '^AGE-SECRET-KEY-1[0-9A-Z]+$' id.txt
assert_grep "the recipient is an age1 key" '^age1[0-9a-z]{58}$' recipient.txt

# --- age reads what rete wrote, and writes for rete --------------------------
echo "== age side: the real age =="
# shellcheck disable=SC2016  # the script is expanded in the age container, not here
age_side '
  REC="$(cat recipient.txt)"
  age -d -i id.txt -o age-d-x25519.dec rete-x25519.rete.age; echo $? >age_d_x25519.code
  age -d -i id.txt -o age-d-built.dec rete-built.rete.age;   echo $? >age_d_built.code
  printf "%s\n" "$PASS" | script -qec "age -d -o age-d-pass.dec rete-pass.rete.age" /dev/null >/dev/null
  echo $? >age_d_pass.code
  printf "%s\n" "$PASS" | script -qec "age -d -o age-d-built-pass.dec rete-built-pass.rete.age" /dev/null >/dev/null
  echo $? >age_d_built_pass.code
  age -r "$REC" -o age-x25519.rete.age plain.rete; echo $? >age_e_x25519.code
  printf "%s\n%s\n" "$PASS" "$PASS" | script -qec "age -p -o age-pass.rete.age plain.rete" /dev/null >/dev/null
  echo $? >age_e_pass.code
  true
'
for n in age_d_x25519 age_d_built age_d_pass age_d_built_pass age_e_x25519 age_e_pass; do
  assert_eq "age: $n" 0 "$(cat "$n.code" 2>/dev/null || echo 99)"
done
assert_same "age -d of rete encrypt (X25519) is the plain .rete, byte for byte" plain.rete age-d-x25519.dec
assert_same "age -d of rete encrypt (passphrase) is the plain .rete, byte for byte" plain.rete age-d-pass.dec
assert_same "age -d of rete build --encrypt-to is what rete decrypt gives" rete-built.dec age-d-built.dec
assert_same "age -d of rete build --encrypt-passphrase-env is what rete decrypt gives" \
  rete-built-pass.dec age-d-built-pass.dec

# --- rete reads what age wrote -----------------------------------------------
echo "== rete side: read the files age made (dev container) =="
# shellcheck disable=SC2086
$DEV_RUN bash tests/interop/age_rete_side.sh read
code=$?
echo "  (dev container exit $code)"
if [ $code -ne 0 ]; then
  echo "the rete side did not run; aborting" >&2
  exit $code
fi
for q in count one text; do
  for f in age-x25519 age-pass; do
    assert_eq "rete: query $q on $f.rete.age" 0 "$(cat "q_${q}_$f.code" 2>/dev/null || echo 99)"
    assert_same "…the same answer as on the plain file ($q, $f)" "q_${q}_plain.out" "q_${q}_$f.out"
  done
done
assert_grep "the answers are not empty" 'example.test/s1234"' q_text_plain.out
for f in age-x25519 age-pass; do
  assert_eq "rete: lazy open of $f.rete.age" 0 "$(cat "lazy_text_$f.code" 2>/dev/null || echo 99)"
  assert_same "…the same answer on the ranged open ($f)" q_text_plain.out "lazy_text_$f.out"
  assert_same "rete decrypt of age's $f file is the plain .rete, byte for byte" plain.rete "${f}.dec"
done
assert_ne=$(cat wrong_key.code 2>/dev/null || echo 0)
if [ "$assert_ne" != 0 ]; then pass "a file with no identity fails [$assert_ne]"; else fail "a file with no identity fails"; fi
assert_grep "…and the error names the flag" '[-][-]identity' wrong_key.err

echo
if [ "$fails" -eq 0 ]; then
  echo "age interop: all checks passed"
  exit 0
fi
echo "age interop: $fails check(s) failed"
exit 1

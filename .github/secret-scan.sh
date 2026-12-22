#!/usr/bin/env bash
# The secret scan of gates.yml: gitleaks over every commit of the history of the commit it checks, and nothing else.
#
#   .github/secret-scan.sh <gitleaks binary> [<repository folder>]
#
# - The commit is named by its full sha and the revisions end with `--`, so no file or folder of a pull request (one named
#   `HEAD`, say) can be read as the revision. For a pull request that commit is the merge commit, so its history is main's
#   and the pull request's: a value one of its commits added and a later one removed is still found. Other branches the
#   checkout fetched are not read.
# - The settings come only from .github/: the config, gitleaks' default rules; an ignore file only if one is ever put in
#   .github/; a .gitleaksignore at the root is removed first (gitleaks always reads one there); a .gitleaks.toml anywhere
#   else is not read, since --config names one; inline gitleaks:allow comments are ignored.
# - A scan that read no commit, that says no count, or that logged an error is a failure, whatever gitleaks' own exit was.
# Its test: .github/secret-scan.test.mjs, run with the pinned gitleaks before the scan.
set -euo pipefail
gitleaks=${1:?"usage: secret-scan.sh <gitleaks binary> [<repository folder>]"}
cd "${2:-.}"
rm -f .gitleaksignore
sha=$(git rev-parse --verify --end-of-options 'HEAD^{commit}')
log=$(mktemp)
trap 'rm -f "$log"' EXIT
set +e
"$gitleaks" git --redact --no-banner --no-color --exit-code 1 \
  --config .github/gitleaks.toml --gitleaks-ignore-path .github --ignore-gitleaks-allow \
  --log-opts="--full-history $sha --" . >"$log" 2>&1
code=$?
set -e
cat "$log"
if grep -qE '(^| )ERR( |$)' "$log"; then
  echo "::error title=secret-scan::gitleaks logged an error (above), so the scan is not trusted"
  exit 1
fi
scanned=$(sed -nE 's/.* ([0-9]+) commits scanned\..*/\1/p' "$log" | tail -n 1)
if [ -z "$scanned" ] || [ "$scanned" -eq 0 ]; then
  echo "::error title=secret-scan::gitleaks read ${scanned:-no} commits of $sha, so nothing was checked"
  exit 1
fi
echo "secret-scan: $scanned commits of $sha read"
exit "$code"

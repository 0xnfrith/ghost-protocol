#!/usr/bin/env bash
# NOTICE and docs/provenance.md against the tree: NOTICE names the pinned buzz-mcp commit and every package bundled into it, the
# provenance note lists the same packages, and the adapter's licence counts in the note are the lockfile's. No network, no secret.
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
pass=0
fail=0
check() {
  local n=$1
  shift
  if "$@" >/dev/null 2>&1; then pass=$((pass + 1)); echo "ok    $n"; else fail=$((fail + 1)); echo "FAIL  $n"; fi
}
NOTICE=$ROOT/NOTICE
NOTE=$ROOT/docs/provenance.md
pin=$(sed -n 's/^commit=//p' "$ROOT/adapters/buzz/buzz-mcp.pin")
check "the pin is a full commit id" bash -c "[[ '$pin' =~ ^[0-9a-f]{40}\$ ]]"
check "NOTICE names the pinned commit" grep -qF "$pin" "$NOTICE"
check "NOTICE says the Buzz rules are adapted from Block's sections" grep -qF 'persona/buzz-rules.md is adapted from the base-prompt sections' "$NOTICE"
# shellcheck disable=SC2016  # backticks are the note's own text
check "the note lists the Buzz rules" grep -qF '`persona/buzz-rules.md`' "$NOTE"
check "the rules' source record is of the pinned commit" grep -qx "commit=$pin" "$ROOT/persona/buzz-rules.source"
check "NOTICE does not say the upstream has no notice file" bash -c "! grep -qi 'has no NOTICE file' '$NOTICE'"
check "NOTICE quotes the upstream's attribution" grep -q 'Apache-2.0 license is preserved' "$NOTICE"
check "NOTICE has the Apache License text" grep -q 'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION' "$NOTICE"
check "NOTICE has the MIT License text" grep -q 'Permission is hereby granted, free of charge' "$NOTICE"
bundled=(
  "@modelcontextprotocol/server"
  "@noble/ciphers"
  "@noble/curves"
  "@noble/hashes"
  "@scure/base"
  "ccount"
  "character-entities"
  "decode-named-character-reference"
  "escape-string-regexp"
  "mdast-util-find-and-replace"
  "mdast-util-from-markdown"
  "mdast-util-gfm"
  "mdast-util-gfm-autolink-literal"
  "mdast-util-gfm-footnote"
  "mdast-util-gfm-strikethrough"
  "mdast-util-gfm-table"
  "mdast-util-gfm-task-list-item"
  "mdast-util-to-string"
  "micromark"
  "micromark-core-commonmark"
  "micromark-extension-gfm"
  "micromark-extension-gfm-autolink-literal"
  "micromark-extension-gfm-footnote"
  "micromark-extension-gfm-strikethrough"
  "micromark-extension-gfm-table"
  "micromark-extension-gfm-task-list-item"
  "micromark-factory-destination"
  "micromark-factory-label"
  "micromark-factory-space"
  "micromark-factory-title"
  "micromark-factory-whitespace"
  "micromark-util-character"
  "micromark-util-chunked"
  "micromark-util-classify-character"
  "micromark-util-combine-extensions"
  "micromark-util-decode-numeric-character-reference"
  "micromark-util-decode-string"
  "micromark-util-html-tag-name"
  "micromark-util-normalize-identifier"
  "micromark-util-resolve-all"
  "micromark-util-subtokenize"
  "nostr-tools"
  "unist-util-is"
  "unist-util-stringify-position"
  "unist-util-visit-parents"
  "yaml"
  "zod"
)
for p in "${bundled[@]}"; do
  check "NOTICE names $p" grep -qF -- "  $p " "$NOTICE"
  check "the note lists $p" grep -qF -- "\`$p\`" "$NOTE"
done
check "NOTICE has the copyright lines (noble, zod, micromark and its kin, yaml, escape-string-regexp)" bash -c "grep -q 'Copyright (c) 2022 Paul Miller' '$NOTICE' && grep -q 'Copyright (c) 2025 Colin McDonnell' '$NOTICE' && grep -q 'Copyright (c) Titus Wormer' '$NOTICE' && grep -q 'Copyright Eemeli Aro' '$NOTICE' && grep -q 'Copyright (c) Sindre Sorhus' '$NOTICE'"
check "NOTICE has the ISC License text (yaml)" grep -q 'Permission to use, copy, modify, and/or distribute this software for any purpose' "$NOTICE"

# The licence counts in the note are the lockfile's, for the packages that are not development-only.
if command -v node >/dev/null; then
  counts=$(node -e '
    const l = JSON.parse(require("fs").readFileSync(process.argv[1]));
    const c = {}; let n = 0;
    for (const [k, v] of Object.entries(l.packages)) { if (!k || v.dev) continue; n++; c[v.license] = (c[v.license] || 0) + 1; }
    console.log(n + " " + ["MIT", "ISC", "BSD-3-Clause", "BSD-2-Clause", "Unlicense"].map((x) => c[x] || 0).join(" ") + " " + Object.keys(c).length);
  ' "$ROOT/adapters/buzz/package-lock.json")
  read -r n mit isc bsd3 bsd2 un kinds <<<"$counts"
  check "the lockfile has only those five licences" test "$kinds" = 5
  check "the note says $n packages" grep -qF "$n packages" "$NOTE"
  check "the note's counts are the lockfile's" grep -qF "MIT ($mit), ISC ($isc), BSD-3-Clause ($bsd3), BSD-2-Clause ($bsd2), Unlicense ($un" "$NOTE"
fi

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]

#!/usr/bin/env bash
# Publishes a release's npm tarballs, from the public repository that holds
# them, through npm's trusted publishing. Written into the public repository
# as .github/npm-publish.sh, beside .github/workflows/npm-publish.yml, which
# runs it.
#
# Settings, from the environment:
#   TAG      vX.Y.Z, the release whose assets are published
#   DRY_RUN  true or false: true runs every check and `npm publish --dry-run`
#   REF      the ref the workflow runs at: refs/tags/TAG to publish
#   REPO     OWNER/NAME of this repository; GH_TOKEN reads its release
#
# In this order, and nothing is published before step 4:
#   1. TAG is vX.Y.Z, and a publish runs at TAG's own ref.
#   2. The release's assets are downloaded and match its SHA256SUMS, and
#      PACKAGES names only tarballs SHA256SUMS lists.
#   3. Every tarball is the package PACKAGES says, at TAG's version, and npm
#      either lacks the version or has it with these bytes. A version on npm
#      with other bytes is refused, and so is a package npm does not have at
#      all: its first version is published by hand, and trusted publishing
#      is set up on it after.
#   4. What npm lacks is published, in PACKAGES' order, with no provenance,
#      from the release's own URL and never a path: npm writes what it was
#      given into the version's public record as _resolved and _from, and a
#      path names the machine. npm is read back to have these bytes, and the
#      record is held to npm-record-check.mjs's closed list. A re-run leaves
#      what is there and publishes the rest.
#
# npm answers a publish before the version can be read: on 2026-11-30 it took
# one to seven minutes ("Your package is being processed"; run 46487759656 in
# plevsy/sdk-typescript failed reading it back at once). Step 4 asks every
# NPM_POLL_SECONDS (15) for up to NPM_POLL_MAX (900) seconds, saying what it
# waits for, and only then compares.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

: "${TAG:?}" "${DRY_RUN:?}" "${REF:?}" "${REPO:?}" "${GH_TOKEN:?}"
fail() { echo "npm-publish: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
poll_every=${NPM_POLL_SECONDS:-15}
poll_max=${NPM_POLL_MAX:-900}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

step "1. the tag"
[[ "$TAG" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || fail "TAG $TAG is not vX.Y.Z"
version=${BASH_REMATCH[1]}
case "$DRY_RUN" in
  false) [ "$REF" = "refs/tags/$TAG" ] || fail "a publish runs at $TAG's tag, not $REF" ;;
  true) ;;
  *) fail "DRY_RUN is true or false, not $DRY_RUN" ;;
esac
echo "$TAG, dry_run $DRY_RUN"

step "2. the release's assets"
gh release download "$TAG" -R "$REPO" -D "$work/assets" >/dev/null || fail "could not download the release $TAG"
cd "$work/assets"
[ -f SHA256SUMS ] && [ -f PACKAGES ] || fail "the release $TAG has no SHA256SUMS or no PACKAGES"
if command -v sha256sum >/dev/null; then sha256sum -c --strict SHA256SUMS; else shasum -a 256 -c SHA256SUMS; fi || fail "the assets do not match SHA256SUMS"
grep -q '  PACKAGES$' SHA256SUMS || fail "SHA256SUMS does not list PACKAGES"

# integrity FILE: npm's dist.integrity for a tarball.
integrity() { node -e 'process.stdout.write("sha512-"+require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$1"; }
# view SPEC FIELD: the field, or "E404" when npm has no such package or version.
view() {
  local out
  if out=$(npm view "$1" "$2" --json 2>"$work/view.err"); then
    node -e 'const v=JSON.parse(process.argv[1]||"null");process.stdout.write(v==null?"":String(v))' "$out"
  elif grep -q E404 "$work/view.err" || grep -q '"code": *"E404"' <<<"$out"; then
    echo E404
  else
    cat "$work/view.err" >&2
    fail "npm view $1 failed"
  fi
}

step "3. the tarballs, and what npm has"
publish=()
while read -r name file; do
  [ -n "$name" ] || continue
  grep -q "  $file\$" SHA256SUMS || fail "PACKAGES names $file, which SHA256SUMS does not list"
  inside=$(tar -xOzf "$file" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);process.stdout.write(p.name+"@"+p.version)})')
  [ "$inside" = "$name@$version" ] || fail "$file is $inside, not $name@$version"
  mine=$(integrity "$file")
  there=$(view "$name@$version" dist.integrity)
  if [ "$there" = E404 ] || [ -z "$there" ]; then
    [ "$(view "$name" name)" != E404 ] || fail "$name is not on npm: its first version is published by hand (RELEASING.md), and trusted publishing is set up on it after. Nothing was published."
    echo "$name@$version: to publish"
    publish+=("$name $file")
  elif [ "$there" = "$mine" ]; then
    echo "$name@$version: on npm with these bytes already"
  else
    fail "$name@$version is on npm as $there, not this tarball's $mine. Nothing was published."
  fi
done < PACKAGES

step "4. out"
[ "${#publish[@]}" -gt 0 ] || { echo "npm-publish: $TAG is on npm already, every package"; exit 0; }
for entry in "${publish[@]}"; do
  name=${entry% *}
  file=${entry#* }
  url="${DOWNLOADS:-https://github.com}/$REPO/releases/download/$TAG/$file"
  if [ "$DRY_RUN" = true ]; then
    npm publish "$url" --access public --provenance=false --dry-run
    echo "$name@$version: would be published from $url"
    continue
  fi
  npm publish "$url" --access public --provenance=false
  mine=$(integrity "$file")
  waited=0
  while there=$(view "$name@$version" dist.integrity); [ "$there" = E404 ] || [ -z "$there" ]; do
    [ "$waited" -lt "$poll_max" ] ||
      fail "$name@$version is not on npm ${poll_max}s after the publish. npm may still be processing it: read npm view $name@$version dist.integrity, and run this again once it answers; a re-run leaves what is there."
    echo "$name@$version: published; waiting for npm to show it (${waited}s of ${poll_max}s; it took one to seven minutes on 2026-11-30)"
    sleep "$poll_every"
    waited=$((waited + poll_every))
  done
  [ "$there" = "$mine" ] || fail "$name@$version is on npm as $there after the publish, not this tarball's $mine"
  node "$here/npm-record-check.mjs" --registry "${NPM_REGISTRY:-https://registry.npmjs.org}" --tarball "$file" --from "$url" --publisher github-actions ||
    fail "$name@$version's record on npm holds a field outside the allowed list (above). Nothing more was published."
  echo "$name@$version: published from $url"
done
echo "npm-publish: $TAG $([ "$DRY_RUN" = true ] && echo rehearsed || echo published)"

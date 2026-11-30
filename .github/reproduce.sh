#!/usr/bin/env bash
# Rebuilds this release's npm packages from source/ and compares them with
# the published tarballs: what anyone can run to check that what npm serves
# is this source, built. The tests are not in the public tree; this
# rebuilds and compares, nothing more.
#
#   .github/reproduce.sh [--against DIR] [--contents]
#
# Run it with the Node and npm .github/reproduce.json names, as the release
# built with; it says so when they differ. An npm tarball is gzip, and
# another Node's zlib compresses the same files to other bytes: with another
# Node the integrity differs while every file inside is the same, which the
# script reports and, without --contents, fails on. On 2026-11-30 a Mac with
# Node 26 rebuilt @plevsy/sdk 0.3.1 to the same files and another gzip; Node
# 24.22.3 with npm 11.21.2 rebuilt npm's bytes.
#
#   --against DIR  compare with the tarballs in DIR (a release's assets)
#                  instead of npm's
#   --contents     the same files are enough: for a check made with another
#                  Node, which proves the source and not the compression
#
# It works on a copy and leaves the checkout as it was. Needs node, npm, tar
# and gzip; NPM_CONFIG_REGISTRY points npm elsewhere.
set -euo pipefail

usage="usage: reproduce.sh [--against DIR] [--contents]"
here=$(cd "$(dirname "$0")/.." && pwd)
against="" contents=false
while [ $# -gt 0 ]; do
  case "$1" in
    --against) against=$(cd "${2:?$usage}" && pwd); shift 2 ;;
    --contents) contents=true; shift ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
conf="$here/.github/reproduce.json"
[ -f "$conf" ] && [ -d "$here/source" ] || { echo "reproduce: no .github/reproduce.json or source/ in $here" >&2; exit 2; }
pin() { node -e 'process.stdout.write(String(require(process.argv[1])[process.argv[2]]))' "$conf" "$1"; }
want_node=$(pin node) want_npm=$(pin npm)
have_node=$(node -p process.versions.node) have_npm=$(npm --version)
echo "reproduce: Node $have_node and npm $have_npm; the release built with Node $want_node and npm $want_npm"
[ "$have_node" = "$want_node" ] && [ "$have_npm" = "$want_npm" ] ||
  echo "reproduce: not the release's Node and npm: the files can match while the gzip bytes do not"

sha() { node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash(process.argv[1]).update(f.readFileSync(process.argv[2])).digest(process.argv[3]))' "$@"; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$here/source" "$work/source"
mkdir -p "$work/out" "$work/theirs" "$work/a" "$work/b"
cd "$work/source"
npm ci --ignore-scripts --no-audit --no-fund
npm run build

failed=0
while read -r dir name; do
  version=$(node -p "require('./$dir/package.json').version")
  file=$(cd "$dir" && npm pack --json --ignore-scripts --pack-destination "$work/out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s)[0].filename.replace(/^.*\//,"")))')
  if [ -n "$against" ]; then
    theirs="$against/$file" where="$against/$file"
    [ -f "$theirs" ] || { echo "reproduce: $name@$version: no $file in $against" >&2; failed=1; continue; }
  else
    theirs="$work/theirs/$file" where=$(npm view "$name@$version" dist.tarball)
    curl -fsSL --retry 3 -o "$theirs" "$where"
  fi
  mine="sha512-$(sha sha512 "$work/out/$file" base64)"
  if [ "$mine" = "sha512-$(sha sha512 "$theirs" base64)" ]; then
    echo "reproduce: $name@$version: the same bytes as $where, $mine"
    continue
  fi
  gzip -dc "$work/out/$file" > "$work/mine.tar"
  gzip -dc "$theirs" > "$work/theirs.tar"
  if [ "$(sha sha256 "$work/mine.tar" hex)" = "$(sha sha256 "$work/theirs.tar" hex)" ]; then
    echo "reproduce: $name@$version: the same files as $where, compressed to other bytes ($mine)"
    $contents || failed=1
  else
    echo "reproduce: $name@$version: other files than $where:" >&2
    rm -rf "$work/a" "$work/b" && mkdir -p "$work/a" "$work/b"
    tar -xf "$work/mine.tar" -C "$work/a" && tar -xf "$work/theirs.tar" -C "$work/b"
    diff -rq "$work/a" "$work/b" >&2 || true
    failed=1
  fi
done < <(node -e 'for (const p of require(process.argv[1]).packages) console.log(`${p.dir} ${p.name}`)' "$conf")
[ "$failed" = 0 ] || { echo "reproduce: FAILED" >&2; exit 1; }
echo "reproduce: every package rebuilt from source/"

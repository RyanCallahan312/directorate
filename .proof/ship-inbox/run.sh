#!/bin/bash
set -euo pipefail
export LC_ALL=C

# Execute this file from the immutable PROOF checkout under the canonical lock.
[[ $# == 10 ]]
phase=$1 repo=$2 proof=$3 proof_tree=$4 product_tree=$5 projection_tree=$6
product=$7 deps=$8 out=$9 pre=${10}
base=95a915d83063c0c30a6deba77e6437f6da0f4155
base_tree=23941b0e36387799a2bcefa84c7c9e60004ce4a7
scratch=$(cd -P -- "${TMPDIR%/}/opencode" && pwd -P)
pkg=packages/opencode-directorate
here=.proof/ship-inbox
node=$HOME/.local/share/mise/installs/node/24.11.0/bin/node
python=$HOME/.local/share/mise/installs/python/3.13.1/bin/python3
git_repo() { git -C "$repo" "$@"; }
die() { printf '%s\n' "$*" >&2; exit 2; }
same() { [[ $1 == "$2" ]] || die "pin mismatch: $1 != $2"; }
oid() { [[ $1 =~ ^[0-9a-f]{40}$ ]] || die "not a full object ID: $1"; }
hash_file() { shasum -a 256 "$1" | cut -d ' ' -f 1; }

[[ $phase == pre-switch || $phase == actual-product ]]
[[ $out == "$scratch/"* && ! -e $out ]]
same "$(cd -P -- "$(dirname "$out")" && pwd -P)" "$(dirname "$out")"
for pin in "$proof" "$proof_tree" "$product_tree" "$projection_tree"; do oid "$pin"; done
same "$("$node" --version)" v24.11.0
same "$(git_repo rev-parse "$base^{tree}")" "$base_tree"
same "$(git_repo show -s --format='%H %T %P' "$proof")" "$proof $proof_tree $base"
same "$(git_repo cat-file -t "$product_tree")" tree
same "$(git_repo cat-file -t "$projection_tree")" tree

paths=$(git_repo diff --no-renames --name-only "$base" "$proof" --)
[[ -n $paths ]]
same "$(git_repo diff --no-renames --name-only --diff-filter=A "$base" "$proof" --)" "$paths"
while IFS= read -r file; do
  [[ $file =~ ^[A-Za-z0-9._/-]+$ && /$file/ != */src/* && /$file/ != */../* ]] || die "unexpected proof path $file"
  git_repo cat-file -e "$product_tree:$file" 2>/dev/null && die "proof path retained in product: $file"
done <<< "$paths"
proof_patch_sha256=$(git_repo -c core.abbrev=40 diff --no-ext-diff --no-textconv --no-renames \
  --full-index --binary "$base" "$proof" -- | shasum -a 256 | cut -d ' ' -f 1)
overlay=$(git_repo diff --no-renames --name-only "$product_tree" "$projection_tree" --)
if [[ -n $overlay ]]; then
  same "$overlay" "$paths"
  while IFS= read -r file; do
    same "$(git_repo ls-tree "$projection_tree" -- "$file")" "$(git_repo ls-tree "$proof_tree" -- "$file")"
  done <<< "$paths"
fi
same "$(git_repo show "$proof:$here/run.sh" | shasum -a 256 | cut -d ' ' -f 1)" "$(hash_file "$0")"

if [[ $phase == pre-switch ]]; then
  same "$product" -
  same "$pre" -
  subject=$projection_tree
else
  oid "$product"
  same "$(git_repo show -s --format='%H %T %P' "$product")" "$product $product_tree $proof"
  same "$(git_repo rev-list --first-parent "$base..$product")" "$(printf '%s\n%s' "$product" "$proof")"
  [[ -f $pre/pre-switch.log && $(cat "$pre/pre-switch.exit") == 0 ]]
  subject=$product_tree
fi

# The donor is allowed to provide frozen package bytes only, never candidate source.
same "$(cd -P -- "$deps" && pwd -P)" "$deps"
for file in bun.lock package.json "$pkg/package.json"; do
  blob=$(git_repo hash-object "$deps/$file")
  same "$(git_repo rev-parse "$base:$file")" "$blob"
  same "$(git_repo rev-parse "$subject:$file")" "$blob"
done

mkdir "$out"
old=$out/old
next=$out/subject
{
  if [[ $phase == actual-product ]]; then git_repo verify-commit "$product"; fi
  git_repo worktree add --detach "$old" "$proof"
  if [[ $phase == pre-switch ]]; then
    git_repo worktree add --detach "$next" "$proof"
    git -C "$next" read-tree --reset -u "$projection_tree"
  else
    git_repo worktree add --detach "$next" "$product"
  fi
  same "$(git -C "$old" write-tree)" "$proof_tree"
  same "$(git -C "$next" write-tree)" "$subject"
  for work in "$old" "$next"; do
    git -C "$work" diff --quiet
    [[ -z $(git -C "$work" ls-files --others --exclude-standard) ]]
    for modules in node_modules "$pkg/node_modules"; do
      [[ -d $deps/$modules && ! -e $work/$modules ]]
      ln -s "$deps/$modules" "$work/$modules"
    done
  done
} > "$out/setup.log" 2>&1

{
  printf 'phase %s\nbase %s\nbase_tree %s\nproof %s\nproof_tree %s\nproof_patch_sha256 %s\n' \
    "$phase" "$base" "$base_tree" "$proof" "$proof_tree" "$proof_patch_sha256"
  printf 'projection_tree %s\nproduct %s\nproduct_tree %s\nsubject_tree %s\n' \
    "$projection_tree" "$product" "$product_tree" "$subject"
  printf 'old %s\nsubject %s\ndependency_donor %s\nlock %s\nstart_utc %s\n' \
    "$old" "$next" "$deps" "$scratch/sem-exclusive.lock" "$(date -u +%FT%TZ)"
  git_repo ls-tree "$proof" -- $paths
  for tree in "$proof_tree" "$subject"; do
    printf 'source_tree %s\n' "$tree"
    git_repo ls-tree -r "$tree" -- "$pkg/src" bun.lock package.json "$pkg/package.json"
  done
  "$node" --version
  for file in "$deps/$pkg/node_modules/effect/package.json" \
    "$deps/$pkg/node_modules/@xstate/effect/package.json" "$deps/node_modules/xstate/package.json"; do
    if [[ -f $file ]]; then shasum -a 256 "$file"; fi
  done
} > "$out/manifest.txt"

record() {
  local name=$1 mode=$2 expected=$3 rc=0
  local command=("$python" -IB -c 'import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:],timeout=1800).returncode)' \
    "$node" "$old/$here/compare.mjs" "$old" "$next" "$mode")
  {
    printf '%q ' "${command[@]}"
    printf '> %q 2>&1\n' "$out/$name.log"
  } > "$out/$name.command"
  "${command[@]}" > "$out/$name.log" 2>&1 || rc=$?
  printf '%s\n' "$rc" > "$out/$name.exit"
  same "$rc" "$expected"
  if [[ $expected == 0 ]]; then
    grep -q '^{"mode":"full","operations":' "$out/$name.log"
    if grep -qv '^{' "$out/$name.log"; then die "unexpected diagnostic in $name.log"; fi
  else
    grep -q "^AssertionError \\[ERR_ASSERTION\\]: W2_SHIP_INBOX_DISCRIMINATOR:$mode:" "$out/$name.log"
  fi
}

record "$phase" full 0
if [[ $phase == pre-switch ]]; then
  record pre-switch-negative epoch 1
  record pre-switch-negative-notice notice 1
  record pre-switch-negative-inquiry inquiry 1
  record pre-switch-negative-boundary boundary 1
else
  for binding in base base_tree proof proof_tree proof_patch_sha256 projection_tree product_tree; do
    same "$(grep "^$binding " "$pre/manifest.txt")" "$(grep "^$binding " "$out/manifest.txt")"
  done
  cmp "$pre/pre-switch.log" "$out/actual-product.log"
  record negative epoch 1
  record negative-notice notice 1
  record negative-inquiry inquiry 1
  record negative-boundary boundary 1
fi
for work in "$old" "$next"; do git -C "$work" diff --quiet; done
same "$(git -C "$old" write-tree)" "$proof_tree"
same "$(git -C "$next" write-tree)" "$subject"
(
  cd "$out"
  shasum -a 256 ./*.command ./*.exit ./*.log manifest.txt > SHA256SUMS
)

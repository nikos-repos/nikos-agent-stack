#!/usr/bin/env bash
# Build in a disposable checkout. Only the final rename touches the working binary.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
echo "Checking managed OMP..."
version=${1:-}
if [[ -z $version ]]; then
  # npm and bun prepend project dev dependencies (including a different omp).
  while IFS= read -r exe; do
    [[ $exe == */node_modules/.bin/omp || $exe -ef "$root/bin/omp" ]] && continue
    version=$("$exe" --version)
    version=${version#omp/}
    break
  done < <(type -ap omp-stock omp)
fi
if [[ $# -gt 1 || ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo 'usage: bun run omp:update [version]' >&2
  exit 2
fi

mkdir -p "$root/bin"
exec 9>"$root/bin/.update.lock"
flock -n 9 || { echo "Another OMP update is running." >&2; exit 1; }
source=${OMP_SOURCE_REPO:-https://github.com/can1357/oh-my-pi.git}
repo_id=$(printf %s "$source" | sha256sum | cut -d' ' -f1)
inputs=$(sha256sum "$root"/{update.sh,shared-lsp.patch,independent-thinking.patch} | sha256sum)
stamp="$root/bin/.installed"
# Tie the receipt to the actual file, not just the upstream version shared with stock.
receipt() {
  printf '%s\n' "$version $repo_id $inputs $(stat -c '%i %s %z' "$root/bin/omp")"
}
if [[ -x $root/bin/omp && -f $stamp && $(<"$stamp") == "$(receipt)" ]]; then
  echo "Already up to date: omp/$version (both patches installed)"
  exit 0
fi

cache="$root/bin/source-$repo_id"
stage=$(mktemp -d "$root/bin/.build.XXXXXXXX")
cleanup() {
  if [[ -f $stage/source/.git ]]; then
    git -C "$cache" worktree remove --force "$stage/source"
  fi
  rm -rf -- "$stage"
}
trap cleanup EXIT
echo "[1/6] Fetching OMP v$version..."
if [[ ! -d $cache/.git ]]; then
  git init -q "$cache"
  git -C "$cache" remote add origin "$source"
fi
tag="refs/tags/v$version"
if ! git -C "$cache" show-ref --verify --quiet "$tag"; then
  git -C "$cache" fetch --progress --depth=1 --no-tags --filter=blob:none origin "$tag:$tag"
fi
echo "[2/6] Checking out source and applying patches..."
git -C "$cache" worktree add --detach --no-checkout "$stage/source" "$tag"
cd "$stage/source"
# We use the published native addon, not Rust sources or tokenizer training data.
git sparse-checkout set --no-cone '/*' '!/crates/' '!/assets/' '!/MODULE.bazel.lock'
git checkout --progress --detach "$tag"
for patch in shared-lsp independent-thinking; do
  if ! git apply "$root/$patch.patch"; then
    echo "$patch patch conflicts with OMP $version. Rebase the patch before updating." >&2
    exit 1
  fi
done

# Use the release's native addon, not the machine's currently installed OMP addon.
target=$(bun -e 'console.log(process.platform + "-" + process.arch)')
echo "[3/6] Getting native addon for $target..."
archive=$(npm pack --prefer-offline --loglevel=http --ignore-scripts --pack-destination "$stage" "@oh-my-pi/pi-natives-$target@$version")
tar -xzf "$stage/$archive" -C packages/natives/native --strip-components=1 "package/pi_natives.$target.node"
echo "[4/6] Installing dependencies..."
bun install --frozen-lockfile
echo "[5/6] Testing both patches..."
bun test ./packages/coding-agent/test/{thread/lsp-mode,tools/file-write-fallback,lsp-writethrough-gate,tools/lsp-batching}.test.ts
bun test ./packages/coding-agent/test/task/{structured-subagent,parent-effort-cap,effort-hint-revive-ceiling}.test.ts
echo "[6/6] Building and verifying OMP..."
bun --cwd=packages/coding-agent run build
candidate=packages/coding-agent/dist/omp
if [[ $("$candidate" --version) != "omp/$version" ]]; then
  echo "Built binary did not report omp/$version" >&2
  exit 1
fi
mv -f "$candidate" "$root/bin/omp"
receipt > "$stamp"
echo "Ready: $root/bin/omp (omp/$version, shared LSP and independent profile thinking)"

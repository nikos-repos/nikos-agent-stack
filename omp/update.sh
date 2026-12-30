#!/usr/bin/env bash
# Build in a disposable checkout. Only the final rename touches the working binary.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
echo "Checking managed OMP..."
check=
if [[ ${1:-} == --check || ${1:-} == -c ]]; then
  check=1
  shift
fi
version=${1:-}
[[ -n $version ]] || version=$(npm view @oh-my-pi/pi-coding-agent version)
if [[ $# -gt 1 || ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo 'usage: omp update [--check] [version]' >&2
  exit 2
fi

mkdir -p "$root/bin"
exec 9>"$root/bin/.update.lock"
flock -n 9 || { echo "Another OMP update is running." >&2; exit 1; }
source=${OMP_SOURCE_REPO:-https://github.com/can1357/oh-my-pi.git}
repo_id=$(printf %s "$source" | sha256sum | cut -d' ' -f1)
inputs=$(sha256sum "$root"/{update.sh,*.patch} | sha256sum)
stamp="$root/bin/.installed"
# Tie the receipt to the actual file, not just the upstream version shared with stock.
receipt() {
  printf '%s\n' "$version $repo_id $inputs $(stat -c '%i %s %z' "$root/bin/omp")"
}
if [[ -x $root/bin/omp && -f $stamp && $(<"$stamp") == "$(receipt)" ]]; then
  echo "Already up to date: omp/$version (all patches installed)"
  exit 0
fi
if [[ -n $check ]]; then
  echo "Update available: omp/$version with current patches (installed: $("$root/bin/omp" --version 2>/dev/null || echo none))"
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
# Merge from each patch's recorded base blobs, so upstream edits near a hunk do not block it.
for patch in "$root"/*.patch; do
  if ! git apply --3way "$patch"; then
    echo "$(basename "$patch") conflicts with OMP $version. Rebase the patch before updating." >&2
    exit 1
  fi
done

# Use the release's native addon, not the machine's currently installed OMP addon.
target=$(bun -e 'console.log(process.platform + "-" + process.arch)')
echo "[3/6] Getting native addon for $target..."
# A cached package index would not list a release published since the last update.
archive=$(npm pack --prefer-online --loglevel=http --ignore-scripts --pack-destination "$stage" "@oh-my-pi/pi-natives-$target@$version")
tar -xzf "$stage/$archive" -C packages/natives/native --strip-components=1 "package/pi_natives.$target.node"
echo "[4/6] Installing dependencies..."
bun install --frozen-lockfile
echo "[5/6] Testing all patches..."
# A clean text merge can still break the code, and the build does not check types.
bun run --cwd=packages/coding-agent check:types
# These tests load plugins from the home directory, so give them an empty one.
mkdir "$stage/home"
HOME="$stage/home" bun test ./packages/coding-agent/test/{agent-session-todo-reminder-loop,thread/lsp-host,lsp/reconcile-open-files,tools/file-write-fallback,lsp-writethrough-gate,tools/lsp-batching,managed-install}.test.ts
HOME="$stage/home" bun test ./packages/coding-agent/test/task/{structured-subagent,parent-effort-cap,effort-hint-revive-ceiling}.test.ts
echo "[6/6] Building and verifying OMP..."
bun --cwd=packages/coding-agent run build
candidate=packages/coding-agent/dist/omp
if [[ $("$candidate" --version) != "omp/$version" ]]; then
  echo "Built binary did not report omp/$version" >&2
  exit 1
fi
mv -f "$candidate" "$root/bin/omp"
receipt > "$stamp"
echo "Ready: $root/bin/omp (omp/$version, all patches installed)"

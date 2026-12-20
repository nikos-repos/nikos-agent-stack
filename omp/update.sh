#!/usr/bin/env bash
# Build in a disposable checkout. Only the final rename touches the working binary.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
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
stage=$(mktemp -d "$root/bin/.build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
source=${OMP_SOURCE_REPO:-https://github.com/can1357/oh-my-pi.git}
git -c advice.detachedHead=false clone --quiet --depth 1 --no-local --branch "v$version" -- "$source" "$stage/source"
cd "$stage/source"
for patch in shared-lsp independent-thinking; do
  if ! git apply "$root/$patch.patch"; then
    echo "$patch patch conflicts with OMP $version. Rebase the patch before updating." >&2
    exit 1
  fi
done

# Use the release's native addon, not the machine's currently installed OMP addon.
target=$(bun -e 'console.log(process.platform + "-" + process.arch)')
archive=$(npm pack --silent --ignore-scripts --pack-destination "$stage" "@oh-my-pi/pi-natives-$target@$version")
tar -xzf "$stage/$archive" -C packages/natives/native --strip-components=1 "package/pi_natives.$target.node"
bun install --frozen-lockfile
bun test ./packages/coding-agent/test/{thread/lsp-mode,tools/file-write-fallback,lsp-writethrough-gate,tools/lsp-batching}.test.ts
bun test ./packages/coding-agent/test/task/{structured-subagent,parent-effort-cap,effort-hint-revive-ceiling}.test.ts
bun --cwd=packages/coding-agent run build
candidate=packages/coding-agent/dist/omp
if [[ $("$candidate" --version) != "omp/$version" ]]; then
  echo "Built binary did not report omp/$version" >&2
  exit 1
fi
mv -f "$candidate" "$root/bin/omp"
echo "Ready: $root/bin/omp (omp/$version, shared LSP and independent profile thinking)"

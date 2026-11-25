import { test } from "bun:test";
import { strictEqual } from "node:assert/strict";
import { rawCommitIn } from "./predicates.js";

test("raw commit detection matches command boundaries", () => {
  const cases = [
    ["git commit -m x", true],
    ["git -C dir commit -m x", true],
    ["git -c user.name=a commit -m x", true],
    ["cd repo && git commit -m x", true],
    ["git add . ; git commit -m x", true],
    ["git add . && git commit -m x", true],
    ["python3 - <<'PY'\ngit commit -m x\nPY", false],
    ["python3 - <<PY\ngit commit -m x\nPY", true],
    ["cat <<'EOF' | bash\ngit commit -m x\nEOF", true],
    ["echo \"<<'EOF'\"\ngit commit -m x\nEOF", true],
    ["python3 - <<'PY'\ngit commit -m x", true],
    ["python3 - <<\\PY\ngit commit -m x\nPY", false],
    ["python3 - <<-'PY'\ngit commit -m x\n\tPY", false],
    ["bash - <<'PY'\ngit commit -m x\nPY", true],
    ["python3 - <<'PY'\nprose\nPY\ngit add . && git commit -m x", true],
    ["echo ok\ngit commit -m x", true],
    ["`git commit -m x`", true],
    ["git commit --amend --no-edit", true],
    ["git log --oneline", false],
    ["git status", false],
    ["echo commit", false],
    ["git commit-tree abc", false],
    [null, false],
  ] as const;

  for (const [command, expected] of cases) {
    strictEqual(rawCommitIn(command), expected, JSON.stringify(command));
  }
  strictEqual(rawCommitIn(`git ${"-c 'k=v' ".repeat(30)}status`), false);
});

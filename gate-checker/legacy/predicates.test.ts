import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import {
  checkAddedLines,
  contentToAdded,
  diffByLineSet,
  extractManifest,
  homePathConditions,
  isInside,
  loadForbiddenMarkers,
  makeClaimMatcher,
  parseDiffAdditions,
  rawCommitIn,
  readSnapshot,
} from "./predicates.js";

test("uses the installed home-path conditions rather than built-in defaults", () => {
  const rules = join(workspace, "state", "agent", "rules");
  mkdirSync(rules, { recursive: true });
  writeFileSync(
    join(rules, "no-absolute-home-path.md"),
    "---\ncondition:\n  - '/synthetic-homes/[^/]+/'\n---\nUse portable paths.\n",
  );
  const conditions = homePathConditions();
  expect(
    [
      'tool = "/synthetic-homes/example/tool"',
      `tool = "${join("/", "home", "example", "tool")}"`,
      'tool = "./tool"',
      'tool = "${HOME}/tool"',
    ].map((line) => conditions.some((condition) => condition.test(line))),
  ).toEqual([true, false, false, false]);
});

test("refuses missing or unusable installed home-path rules instead of defaulting", () => {
  expect(homePathConditions).toThrow();
  const rules = join(workspace, "state", "agent", "rules");
  mkdirSync(rules, { recursive: true });
  const path = join(rules, "no-absolute-home-path.md");
  for (const source of [
    "No front matter",
    "---\ncondition: []\n---\n",
    "---\ncondition: ['[']\n---\n",
  ]) {
    writeFileSync(path, source);
    expect(homePathConditions).toThrow();
  }
});

test("adds project markers to defaults, matching case-insensitively only in code additions", () => {
  const omp = join(workspace, ".omp");
  mkdirSync(omp);
  writeFileSync(join(omp, "gates-markers.txt"), "# ignore me\n\n  replace before release  \n");
  const added = new Map([
    ...contentToAdded(
      "src/tool.TS",
      [
        "// # ignore me",
        "// REPLACE BEFORE RELEASE",
        "// FIX" + "ME: unfinished",
        "const stub = 1;",
      ].join("\n"),
    ),
    ...contentToAdded("guide.md", "REPLACE BEFORE RELEASE"),
  ]);
  expect(checkAddedLines(added, loadForbiddenMarkers(workspace))).toMatchObject([
    { rule: "unfinished_code_marker", detail: expect.stringContaining("`src/tool.TS` line 2") },
    { rule: "unfinished_code_marker", detail: expect.stringContaining("`src/tool.TS` line 3") },
  ]);
});

test("reports only additions at their new-file line numbers in a unified diff", () => {
  const added = new Map<string, { line: number; text: string }[]>();
  parseDiffAdditions(
    [
      "--- a/src/tool.ts",
      "+++ b/src/tool.ts",
      "@@ -8,3 +10,3 @@",
      " kept",
      "-removed",
      "+first",
      " still kept",
      "@@ -20 +22,2 @@",
      " more context",
      "+second",
    ].join("\n"),
    added,
  );
  expect([...added]).toEqual([
    [
      "src/tool.ts",
      [
        { line: 11, text: "first" },
        { line: 23, text: "second" },
      ],
    ],
  ]);
});

test("counts an extra duplicate line as new but does not treat reordered lines as additions", () => {
  expect([...diffByLineSet("src/tool.ts", "first\nsecond", "second\nfirst\nsecond")]).toEqual([
    ["src/tool.ts", [{ line: 3, text: "second" }]],
  ]);
});

test("distinguishes a missing manifest from an explicitly read-only subagent report", () => {
  expect(extractManifest("The subagent reported no changes.")).toBeNull();
  expect(extractManifest("<changed-files>\n</changed-files>")).toEqual([]);
  expect(extractManifest('{"result":{"changed_files":null}}')).toEqual([]);
  expect(extractManifest('```json\n{"result":{"changedFiles":["src/tool.ts"]}}\n```')).toEqual([
    "src/tool.ts",
  ]);
  expect(extractManifest("<changed-files>\n- `src/tool.ts`\n</changed-files>")).toEqual([
    "src/tool.ts",
  ]);
});

test("matches subagent file claims against the diff from the repo root, tool cwd, or absolute path", () => {
  const repo = join(workspace, "repo");
  const toolCwd = join(repo, "src");
  const matches = makeClaimMatcher(new Set(["src/tool.ts"]), repo, toolCwd);
  expect(
    [
      "./src/tool.ts",
      "tool.ts",
      join(toolCwd, "tool.ts"),
      join(workspace, "other", "tool.ts"),
      "other.ts",
    ].map(matches),
  ).toEqual([true, true, true, false, false]);
  const noGit = makeClaimMatcher(new Set(["./src/tool.ts"]), null, workspace);
  expect(["src/tool.ts", "tool.ts"].map(noGit)).toEqual([true, false]);
});

test("a sibling sharing the repository name prefix is outside its scope", () => {
  const repo = join(workspace, "repo");
  expect(isInside(repo, join(repo, "src/tool.ts"))).toBe(true);
  expect(isInside(repo, join(workspace, "repo-other", "tool.ts"))).toBe(false);
});

test("catches raw commits, including quoted mentions, unless safely inside a closed quoted here-document", () => {
  expect(
    [
      "git commit --amend",
      "cd repo && VAR=value command git -C 'project dir' -c user.name=Test commit",
      "git status\ngit --git-dir=.git commit",
      "echo `git commit`",
      "cat <<MARK\ngit commit\nMARK",
      "sh <<'MARK'\ngit commit\nMARK",
      "cat <<'MARK' | sh\ngit commit\nMARK",
      "cat <<'MARK'\ngit commit",
      "echo \"<<'MARK'\"\ngit commit\nMARK",
      "cat <<'MARK'\ngit commit\nMARK",
      "cat <<-'MARK'\n\tgit commit\n\tMARK",
      "git status; git commit-tree oid",
    ].map(rawCommitIn),
  ).toEqual([true, true, true, true, true, true, true, true, true, false, false, false]);
});

test("snapshot readers distinguish an empty file from a missing, oversized, or non-file path", () => {
  const empty = join(workspace, "empty");
  const text = join(workspace, "text");
  writeFileSync(empty, "");
  writeFileSync(text, "éa");
  expect([
    readSnapshot(empty, 0),
    readSnapshot(text, 3),
    readSnapshot(text, 2),
    readSnapshot(workspace),
    readSnapshot(join(workspace, "missing")),
  ]).toEqual(["", "éa", null, null, null]);
});

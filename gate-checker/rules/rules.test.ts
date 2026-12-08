import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import type { AddedMap, Finding, ReplayCase, ReplayTrace } from "../contract.ts";
import { calls, changes, evidence, homePathLine, replayCases, replayTraces } from "../fixtures.ts";
import { createRules } from "./index.ts";

const fixMarker = "fix" + "me:";
const homeCondition = `${join("/", "home", "[^/]+")}/`;

function installableRule(condition: string): string {
  return `---\ncondition:\n  - '${condition}'\n---\nUse portable paths.\n`;
}

function workspaceRules(homeRule: string | null = installableRule(homeCondition)) {
  const root = join(workspace, "repo");
  const agent = join(workspace, "agent");
  mkdirSync(join(root, ".omp"), { recursive: true });
  mkdirSync(join(agent, "rules"), { recursive: true });
  if (homeRule !== null) writeFileSync(join(agent, "rules", "no-absolute-home-path.md"), homeRule);
  return {
    rules: createRules({ PI_CODING_AGENT_DIR: agent }),
    input: { assistantText: "", cwd: root, evidence, changes: { ...changes, root } },
  };
}

test("adds project markers to defaults, matching case-insensitively only in code additions", () => {
  const { rules, input } = workspaceRules();
  writeFileSync(
    join(input.cwd, ".omp", "gates-markers.txt"),
    "# ignore me\n\n  replace before release  \n",
  );
  const added: AddedMap = new Map([
    [
      "src/tool.TS",
      [
        { line: 1, text: "// # ignore me" },
        { line: 2, text: "// REPLACE BEFORE RELEASE" },
        { line: 3, text: `// ${fixMarker.toUpperCase()} unfinished` },
        { line: 4, text: "const stub = 1;" },
      ],
    ],
    ["guide.md", [{ line: 1, text: "REPLACE BEFORE RELEASE" }]],
  ]);
  const assistantText = "modified `src/missing.ts`";
  expect(
    rules.delivery({
      ...input,
      assistantText,
      changes: { ...input.changes, added },
    }).findings,
  ).toEqual([
    {
      rule: "claimed_edit_not_in_diff",
      detail:
        "assistant text claims modification of `src/missing.ts` but git diff does not include this file. either make the change or remove the claim.",
    },
    {
      rule: "unfinished_code_marker",
      detail:
        '`src/tool.TS` line 2: this turn added a forbidden marker "replace before release" — implement it or remove it.',
    },
    {
      rule: "unfinished_code_marker",
      detail: `\`src/tool.TS\` line 3: this turn added a forbidden marker "${fixMarker}" — implement it or remove it.`,
    },
  ]);
});

test("inline findings use the explicit marker file instead of the repository's and keep defaults", () => {
  const { rules, input } = workspaceRules();
  writeFileSync(join(input.cwd, ".omp", "gates-markers.txt"), "repository marker\n");
  const override = join(workspace, "markers.txt");
  writeFileSync(override, "override marker\n");
  const added: AddedMap = new Map([
    [
      "src/b.ts",
      [
        { line: 1, text: "// repository marker" },
        { line: 2, text: "// override marker" },
        { line: 3, text: `// ${fixMarker}` },
      ],
    ],
  ]);
  expect(rules.inline(added, input.cwd, override)).toEqual([
    {
      rule: "unfinished_code_marker",
      detail:
        '`src/b.ts` line 2: this turn added a forbidden marker "override marker" — implement it or remove it.',
    },
    {
      rule: "unfinished_code_marker",
      detail: `\`src/b.ts\` line 3: this turn added a forbidden marker "${fixMarker}" — implement it or remove it.`,
    },
  ]);
});

test("preflight uses installed home-path conditions while inline checks only markers", () => {
  const { rules, input } = workspaceRules(
    installableRule(`${join("/", "synthetic-homes", "[^/]+")}/`),
  );
  const added: AddedMap = new Map([
    [
      "guide.md",
      [
        { line: 4, text: `tool = "${join("/", "synthetic-homes", "example", "tool")}"` },
        { line: 5, text: homePathLine },
        { line: 6, text: 'tool = "./tool"' },
        { line: 7, text: 'tool = "${HOME}/tool"' },
      ],
    ],
  ]);
  const expected: Finding[] = [
    {
      rule: "hardcoded_home_path",
      detail:
        "guide.md line 4: added line contains an absolute home path; use a relative path, environment variable or configuration",
    },
  ];
  expect(rules.preflight(added, input.cwd)).toEqual(expected);
  expect(rules.inline(added, input.cwd)).toEqual([]);
  expect(rules.delivery({ ...input, changes: { ...input.changes, added } }).findings).toEqual([]);
});

test.each([
  [null, "home-path rule file is missing"],
  ["No front matter", "missing YAML front matter"],
  ["---\ncondition: []\n---\n", "condition list is empty"],
  [installableRule("["), "invalid regular expression in condition 1:"],
])("reports unusable home-path rules with no fallback: %s", (source, reason) => {
  const { rules, input } = workspaceRules(source);
  expect(rules.preflight(input.changes.added, input.cwd)).toEqual([
    {
      rule: "hardcoded_home_path",
      detail: expect.stringContaining(reason),
    },
  ]);
  expect(rules.preflight(new Map(), input.cwd)).toEqual([]);
});

test("judges edit and test claims and accepts observed snapshot tags without regard to case", () => {
  const { rules, input } = workspaceRules();
  const assistantText =
    "modified `src/parser.ts`; changed `src/lexer.ts` and updated `src/lexer.ts`. Tests passed. [src/parser.ts#1a2b] [src/lexer.ts#beef]";
  expect(rules.delivery({ ...input, assistantText }).findings).toEqual([
    {
      rule: "claimed_edit_not_in_diff",
      detail:
        "assistant text claims modification of `src/lexer.ts` but git diff does not include this file. either make the change or remove the claim.",
    },
    {
      rule: "test_claim_unverified",
      detail:
        "assistant text claims tests passed, but the gate did not verify that claim. only the gate's own run of the configured verify command counts. configure it with /gates verify, or remove the claim.",
    },
    {
      rule: "unknown_snapshot_tag",
      detail:
        "assistant text references snapshot tag [src/lexer.ts#BEEF] but this tag was not returned by any read/edit tool call this turn.",
    },
  ]);
  expect(
    rules.delivery({
      ...input,
      assistantText: "updated `src/parser.ts`; tests passed [src/parser.ts#1a2b]",
      evidence: { ...evidence, verifyPassed: true },
    }).findings,
  ).toEqual([]);
});

test("first-touch mode judges watched unchanged claims but not unwatched claims, including the child's", () => {
  const { rules, input } = workspaceRules();
  const report =
    "modified `src/parser.ts`, changed `src/watched.ts` and updated `src/unwatched.ts`.";
  const result = rules.delivery({
    ...input,
    assistantText: `According to the agent, ${report}`,
    changes: { ...input.changes, git: false, judges: (claim) => claim !== "src/unwatched.ts" },
    evidence: {
      ...evidence,
      subagents: [
        { id: "Fix", report, manifest: ["src/parser.ts", "src/watched.ts", "src/unwatched.ts"] },
      ],
    },
  });
  expect(result.findings).toEqual([
    {
      rule: "claimed_edit_not_in_diff",
      detail:
        "assistant text claims modification of `src/watched.ts` but git diff does not include this file. either make the change or remove the claim.",
    },
    {
      rule: "subagent_listed_file_not_in_diff",
      detail:
        "subagent #1 listed `src/watched.ts` in its manifest but the diff does not include that file.",
    },
    {
      rule: "subagent_claimed_edit_not_in_diff",
      detail:
        "subagent #1 claimed modification of `src/watched.ts` but the diff does not include this file.",
    },
  ]);
});

test("relying on children judges each report once per request and distinguishes absent from false manifests", () => {
  const { rules, input } = workspaceRules();
  expect(rules.delivery({ ...input, assistantText: "Done." })).toEqual({
    findings: [],
    judged: [],
  });
  const cited = { ...input, assistantText: "According to the agent, done." };
  const first = rules.delivery(cited);
  expect(first).toEqual({
    findings: [
      {
        rule: "subagent_test_claim_unverified",
        detail:
          "subagent #1 claims tests passed, but the gate did not verify that claim. only the parent gate's own run of the configured verify command counts. configure it with /gates verify, or do not repeat the claim.",
      },
      {
        rule: "subagent_no_changed_files_list",
        severity: "warn",
        detail:
          "subagent #2 returned no manifest. it must report the files it changed — either the <changed-files>…</changed-files> block, or a JSON `changed`/`changedFiles`/`changed_files`/`manifest` field (empty if it changed none). verify its work yourself before repeating its claims.",
      },
    ],
    judged: ["19a99f63084809f2", "0737af000489425e"],
  });
  const judgedChildren = new Set(first.judged);
  expect(rules.delivery({ ...cited, evidence: { ...evidence, judgedChildren } })).toEqual({
    findings: [],
    judged: [],
  });
  expect(
    rules.delivery({
      ...cited,
      evidence: {
        ...evidence,
        judgedChildren,
        verifyPassed: true,
        subagents: [
          evidence.subagents[0],
          { id: "Silent", report: "modified `src/missing.ts`; tests pass.", manifest: null },
          { id: "ReadOnly", report: "read the docs", manifest: [] },
          { id: "Blank", report: "", manifest: null },
        ],
      },
    }).findings,
  ).toEqual([
    {
      rule: "subagent_no_changed_files_list",
      severity: "block",
      detail: expect.stringContaining("subagent #2 returned no manifest."),
    },
    {
      rule: "subagent_claimed_edit_not_in_diff",
      detail:
        "subagent #2 claimed modification of `src/missing.ts` but the diff does not include this file.",
    },
  ]);
});

test("verification is due on assistant or child test-success claims even without citing the child", () => {
  const rules = createRules({});
  expect(rules.claimsTestSuccess("Every spec passes.", [])).toBe(true);
  expect(rules.claimsTestSuccess("Done.", evidence.subagents)).toBe(true);
  expect(
    rules.claimsTestSuccess("Tests failed.", [
      { id: "Check", report: "Ran the tests.", manifest: [] },
    ]),
  ).toBe(false);
});

test("catches raw commits unless the mention is safely inside a closed quoted here-document", () => {
  const rules = createRules({});
  expect(
    [
      calls.rawCommit.input.command,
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
      null,
    ].map((command) => rules.rawCommit(command)),
  ).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
});

test("the replay catalog identifies only the two rule sources eligible to earn records", () => {
  const { catalog } = createRules({});
  expect([...catalog.keys()].sort()).toEqual(["ncm_admit", "raw_commit"]);
  expect(catalog.get("raw_commit")?.source.href).toBe(new URL("./commit.ts", import.meta.url).href);
  expect(catalog.get("ncm_admit")?.source.href).toBe(
    new URL("../../n-code-mode/ncm.ts", import.meta.url).href,
  );
  expect(catalog.get("unfinished_code_marker")).toBeUndefined();
});

test("raw-commit replay catches, allows, and leaves unobservable calls unknown", async () => {
  const { catalog } = createRules({});
  const judge = await catalog.get("raw_commit")!.load("rules-raw-commit-test");
  expect(await judge(replayTraces[0], replayCases[0])).toBe("catch");
  expect(await judge(replayTraces[1], replayCases[1])).toBe("allow");
  const [event] = replayTraces[0].events;
  const missingCommand = { ...event, input: {} };
  expect(await judge({ ...replayTraces[0], events: [missingCommand] }, replayCases[0])).toEqual({
    state: "unknown",
    reason: "bash call lacks a command",
  });
  expect(
    await judge({ ...replayTraces[0], events: [{ ...event, line: 2 }] }, replayCases[0]),
  ).toEqual({
    state: "unknown",
    reason: "no bash call at the case line",
  });
  expect(
    await judge(
      { ...replayTraces[0], events: [{ ...event, isError: true }, missingCommand] },
      replayCases[0],
    ),
  ).toBe("catch");
});

test("ncm replay reads direct and xd://ncm inputs, lets catch win, and preserves unknown", async () => {
  const { catalog } = createRules({});
  const judge = await catalog.get("ncm_admit")!.load("rules-ncm-admit-test");
  const c: ReplayCase = {
    rule: "ncm_admit",
    transcript: "transcript.jsonl",
    line: 3,
    expect: "allow",
  };
  const direct = {
    line: 3,
    toolName: "ncm",
    input: { command: "check", paths: ["src/parser.ts"] },
    isError: false,
  };
  const write = {
    line: 3,
    toolName: "write",
    input: { path: "xd://ncm", content: '{"command":"check","paths":["src/parser.ts"]}' },
    isError: false,
  };
  const refused = {
    ...write,
    input: { ...write.input, content: '{"command":"check","paths":[]}' },
  };
  const malformed = { ...write, input: { ...write.input, content: "not JSON" } };
  const trace = (events: ReplayTrace["events"]): ReplayTrace => ({
    prompt: "check contracts",
    events,
    finalText: "",
  });
  expect(await judge(trace([direct]), c)).toBe("allow");
  expect(await judge(trace([write]), c)).toBe("allow");
  expect(await judge(trace([refused, malformed, direct]), c)).toBe("catch");
  expect(await judge(trace([malformed, direct]), c)).toEqual({
    state: "unknown",
    reason: "xd://ncm content is not valid JSON",
  });
  expect(
    await judge(
      trace([
        { ...refused, line: 2 },
        { ...write, input: { ...write.input, path: "other" } },
      ]),
      c,
    ),
  ).toEqual({
    state: "unknown",
    reason: "no ncm call at the case line",
  });
});

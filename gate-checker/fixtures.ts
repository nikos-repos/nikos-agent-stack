/** Synthetic values that cross gate modules, so each consumer's check runs without its producer. */
import { join } from "node:path";
import type {
  AuditScope,
  BranchEntry,
  ChangeSet,
  EvidenceSnapshot,
  Finding,
  LeaseRecord,
  LeaseStatus,
  ReplayCase,
  ReplayPredicate,
  ReplayCatalog,
  ReplayTrace,
  SubagentReport,
  ToolCall,
  ToolResult,
} from "./contract.ts";

const repo = join("/", "tmp", "gate-fixture-repo");
const home = join("/", "home", "example");

/** A change set over `repo` whose `has` matches repo-relative and absolute claims. */
export function changeSetOf(files: string[], added: Record<string, string[]> = {}): ChangeSet {
  const set = new Set(files);
  return {
    git: true,
    root: repo,
    files: set,
    added: new Map(
      Object.entries(added).map(([path, lines]) => [
        path,
        lines.map((text, index) => ({ line: index + 1, text })),
      ]),
    ),
    scope: null,
    has: (claimed) =>
      set.has(claimed.startsWith(`${repo}/`) ? claimed.slice(repo.length + 1) : claimed),
    judges: () => true,
  };
}

export const fixtureRepo = repo;
export const changes: ChangeSet = changeSetOf(["src/parser.ts", "src/parser.test.ts"], {
  "src/parser.ts": ["export function parse() {", "  return 1;", "}"],
  "src/parser.test.ts": ['test("parses", () => expect(parse()).toBe(1));'],
});
/** an added line that names an absolute home path, for the completion rule. */
export const homePathLine = `const tool = "${join(home, "tool")}";`;

export const calls: Record<string, ToolCall> = {
  ask: { toolName: "ask", toolCallId: "call-ask", input: {} },
  write: {
    toolName: "write",
    toolCallId: "call-write",
    input: { path: "src/new.ts", content: "x\n" },
  },
  rawCommit: {
    toolName: "bash",
    toolCallId: "call-commit",
    input: { command: 'git commit -m "wip"' },
  },
  remove: { toolName: "bash", toolCallId: "call-rm", input: { command: "rm -rf build" } },
  listing: { toolName: "bash", toolCallId: "call-ls", input: { command: "ls -la" } },
};

export const results: Record<string, ToolResult> = {
  read: {
    toolName: "read",
    toolCallId: "call-read",
    input: { path: "src/parser.ts" },
    text: "[src/parser.ts#1A2B]\n1:export function parse() {",
    isError: false,
  },
  edit: {
    toolName: "edit",
    toolCallId: "call-edit",
    input: { path: "src/parser.ts" },
    text: "edited src/parser.ts",
    details: { diff: "--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1,0 +2,1 @@\n+  return 1;\n" },
    isError: false,
  },
  write: {
    toolName: "write",
    toolCallId: "call-write",
    input: { path: "src/new.ts", content: `${homePathLine}\n` },
    text: "wrote src/new.ts",
    isError: false,
  },
  failed: {
    toolName: "bash",
    toolCallId: "call-fail",
    input: { command: "false" },
    text: "exit 1",
    isError: true,
  },
  task: {
    toolName: "task",
    toolCallId: "call-task",
    input: { tasks: [{ task: "fix the parser" }] },
    text: "1 agent finished",
    details: {
      results: [
        {
          id: "ParserFix",
          output: "modified `src/parser.ts`. tests pass.",
          structuredOutput: { data: { changed: ["src/parser.ts"] } },
        },
        {
          id: "DocsFix",
          output: "updated docs.\n<changed-files>\ndocs/parser.md\n</changed-files>",
        },
      ],
    },
    isError: false,
  },
};

export const subagents: SubagentReport[] = [
  { id: "ParserFix", report: "modified `src/parser.ts`. tests pass.", manifest: ["src/parser.ts"] },
  { id: "Silent", report: "done.", manifest: null },
];

export const evidence: EvidenceSnapshot = {
  askedUser: false,
  wroteFiles: true,
  hadToolError: false,
  verifyPassed: false,
  snapshotTags: new Set(["1A2B"]),
  subagents,
  judgedChildren: new Set(),
};

/** one finding per stop family that rules, commands and the root produce. */
export const findings: Finding[] = [
  { rule: "unfinished_code_marker", detail: "src/parser.ts:4 adds a forbidden marker" },
  {
    rule: "claimed_edit_not_in_diff",
    detail: "assistant text claims modification of `src/lexer.ts`",
  },
  { rule: "unknown_snapshot_tag", detail: "src/parser.ts#FFFF was not returned this turn" },
  { rule: "subagent_no_changed_files_list", detail: "subagent #2 returned no manifest" },
  { rule: "verify_command_failed", detail: "`bun test` exited non-zero" },
  { rule: "complexity_check_failed", detail: "src/parser.ts:1 complexity 31", severity: "warn" },
  { rule: "uncommitted_changes", detail: " M src/parser.ts" },
];

export const auditScope: AuditScope = {
  version: 1,
  kind: "uncommitted",
  repo_root: repo,
  resolved: { base: "HEAD" },
  folder: null,
  files: [
    {
      path: "src/parser.ts",
      type: "modified",
      staged: false,
      unstaged: true,
      old_path: null,
      old_mode: "100644",
      new_mode: "100644",
      binary: false,
      submodule: false,
    },
    {
      path: "src/parser.test.ts",
      type: "modified",
      staged: true,
      unstaged: false,
      old_path: null,
      old_mode: "100644",
      new_mode: "100644",
      binary: false,
      submodule: false,
    },
    {
      path: "package.json",
      type: "modified",
      staged: false,
      unstaged: true,
      old_path: null,
      old_mode: "100644",
      new_mode: "100644",
      binary: false,
      submodule: false,
    },
    {
      path: "migrations/002_users.sql",
      type: "added",
      staged: true,
      unstaged: false,
      old_path: null,
      old_mode: null,
      new_mode: "100644",
      binary: false,
      submodule: false,
    },
    {
      path: "src/old.ts",
      type: "deleted",
      staged: true,
      unstaged: false,
      old_path: null,
      old_mode: "100644",
      new_mode: null,
      binary: false,
      submodule: false,
    },
    {
      path: "src/lexer.ts",
      type: "renamed",
      staged: true,
      unstaged: false,
      old_path: "src/tokens.ts",
      old_mode: "100644",
      new_mode: "100644",
      binary: false,
      submodule: false,
    },
    {
      path: "assets/logo.png",
      type: "modified",
      staged: false,
      unstaged: true,
      old_path: null,
      old_mode: "100644",
      new_mode: "100644",
      binary: true,
      submodule: false,
    },
    {
      path: "bin/run",
      type: "modified",
      staged: false,
      unstaged: true,
      old_path: null,
      old_mode: "100644",
      new_mode: "100755",
      binary: false,
      submodule: false,
    },
  ],
  added: {
    "src/parser.ts": [{ line: 2, text: "  return 1;" }],
    "src/parser.test.ts": [{ line: 1, text: 'test("parses", () => expect(parse()).toBe(2));' }],
  },
  digest: "0".repeat(64),
};

/** a session branch holding one active request that bound a repository and ran verify. */
export const journalBranch: BranchEntry[] = [
  { type: "message", message: { role: "user", content: "fix the parser" } },
  {
    type: "custom",
    customType: "omp.gate-checker.journal",
    data: {
      version: 1,
      kind: "request_start",
      request_id: "request-1",
      repo_root: repo,
      baseline_sha: "a".repeat(40),
      baseline_dirty: ["local.ts"],
      baseline_snapshots_hash: "b".repeat(64),
      policy_fingerprint: "policy-1",
    },
  },
  {
    type: "custom",
    customType: "omp.gate-checker.journal",
    data: {
      version: 1,
      kind: "verify",
      request_id: "request-1",
      verify_id: "verify-1",
      root: repo,
      tree_key: "tree-1",
      command: "bun test",
      passed: true,
      outcome: "passed",
    },
  },
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
];

export const replayCases: ReplayCase[] = [
  { rule: "raw_commit", transcript: "transcript.jsonl", line: 3, expect: "catch" },
  { rule: "raw_commit", transcript: "transcript.jsonl", line: 5, expect: "allow" },
];
export const replayTraces: ReplayTrace[] = [
  {
    prompt: "commit it",
    events: [{ line: 3, toolName: "bash", input: { command: "git commit -m x" }, isError: false }],
    finalText: "",
  },
  {
    prompt: "show status",
    events: [{ line: 5, toolName: "bash", input: { command: "git status" }, isError: false }],
    finalText: "",
  },
];
const catchesGitCommit: ReplayPredicate = (trace) => {
  const command = trace.events.at(-1)?.input.command;
  return typeof command === "string" && /\bgit\s+commit\b/.test(command) ? "catch" : "allow";
};
/** a catalog whose one rule catches bash calls that run `git commit`; `load` ignores the hash. */
export const replayCatalog: ReplayCatalog = new Map([
  ["raw_commit", { source: new URL(import.meta.url), load: async () => catchesGitCommit }],
]);

export const leaseRecord: LeaseRecord = {
  schema: 2,
  acquired: true,
  scope: "worktree",
  path: join(repo, ".git", "omp-gates", "leases", "k".repeat(24)),
  token: "token-1",
  repo_root: repo,
  common_dir: join(repo, ".git"),
  owner_id: "owner-1",
  request_id: "request-1",
  session_id: "session-1",
  session_file: join(repo, ".omp", "sessions", "session-1.jsonl"),
  agent_id: "main",
  tool_call_id: "call-write",
  tool_name: "write",
  target: "src/new.ts",
  fence: 3,
  pid: 4242,
  acquired_at: 1_700_000_000_000,
  heartbeat_at: 1_700_000_000_000,
};
export const leaseHeld: LeaseStatus = {
  status: "held",
  stale: false,
  record: leaseRecord,
  reason: null,
  data_path: join(leaseRecord.path, "lease.json"),
  age_ms: 1_200,
  heartbeat_age_ms: 1_200,
  pid_alive: true,
};

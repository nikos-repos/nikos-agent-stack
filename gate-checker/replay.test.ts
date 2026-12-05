import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { workspace } from "../test-workspace.ts";
import type {
  CliIo,
  ReplayCatalog,
  ReplayExpect,
  ReplayPredicate,
  ReplayTrace,
} from "./contract.ts";
import { replayCatalog, replayCases } from "./fixtures.ts";
import { createReplay } from "./replay.ts";

const rule = replayCases[0].rule;
const fixtureEntry = replayCatalog.get(rule)!;
const asyncEntry = {
  ...fixtureEntry,
  async load(hash: string): Promise<ReplayPredicate> {
    const evaluate = await fixtureEntry.load(hash);
    return async (trace, c) => {
      if (trace.events.at(-1)?.line !== c.line)
        return { state: "unknown", reason: "no observed call on the case line" };
      return evaluate(trace, c);
    };
  },
};
const asyncCatalog: ReplayCatalog = new Map([[rule, asyncEntry]]);

function replayEnv() {
  return { OMP_GATE_REPLAY: join(workspace, "state", "replay") };
}

function recordingIo() {
  const lines: [stream: "stdout" | "stderr", text: string][] = [];
  const io: CliIo = {
    out(line) {
      lines.push(["stdout", line]);
    },
    err(line) {
      lines.push(["stderr", line]);
    },
  };
  return { io, lines };
}

function jsonl(path: string, rows: unknown[]) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function message(role: string, content: unknown) {
  return { type: "message", message: { role, content } };
}

function call(id: string, command: string) {
  return { type: "toolCall", name: "bash", id, arguments: { command } };
}

function rawCommitCases(path = join(workspace, "cases.jsonl")) {
  const transcript = join(workspace, "transcript.jsonl");
  jsonl(transcript, [
    message("user", "Inspect the repository"),
    message("assistant", [call("b", "git status"), call("a", "git commit")]),
    message("assistant", [call("c", "git diff")]),
    message("assistant", [{ type: "text", text: "No tool call here" }]),
    message("assistant", [call("d", "git log -1")]),
    message("assistant", [call("e", "git status"), call("f", "git commit --amend")]),
  ]);
  return (...cases: [line: number, expect: ReplayExpect][]) => {
    jsonl(
      path,
      cases.map(([line, expect]) => ({ rule, transcript, line, expect })),
    );
    return path;
  };
}

test("publishes mixed async replay evidence bound to the rule bytes and supplies every call on a case line", async () => {
  const env = replayEnv();
  const path = join(env.OMP_GATE_REPLAY, "cases", `${rule}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  rawCommitCases(path)([2, "catch"], [3, "allow"], [6, "catch"]);
  const digest = Bun.CryptoHasher.hash("sha256", readFileSync(fixtureEntry.source), "hex");
  const suppliedHashes: string[] = [];
  const seen: unknown[][] = [];
  const catalog: ReplayCatalog = new Map([
    [
      rule,
      {
        source: asyncEntry.source,
        async load(hash: string): Promise<ReplayPredicate> {
          suppliedHashes.push(hash);
          const evaluate = await asyncEntry.load(hash);
          return (trace, c) => {
            seen.push(
              trace.events
                .filter((event) => event.line === c.line)
                .map((event) => event.input.command),
            );
            return evaluate(trace, c);
          };
        },
      },
    ],
  ]);
  const replay = createReplay(env, catalog);
  expect(replay.recordsPath).toBe(join(env.OMP_GATE_REPLAY, "records.json"));
  const { io, lines } = recordingIo();
  expect(await replay.run(rule, io)).toEqual({
    code: 0,
    report: { rule, caught: 2, allowed: 1, missed: [], wronglyBlocked: [], unevaluable: [] },
  });
  expect(lines).toEqual([
    [
      "stdout",
      "replay raw_commit: 2 caught, 1 allowed, 0 missed, 0 wrongly blocked, 0 unevaluable",
    ],
  ]);
  expect(seen).toEqual([
    ["git status", "git commit"],
    ["git diff"],
    ["git status", "git commit --amend"],
  ]);
  expect(suppliedHashes).toEqual([digest]);
  expect(JSON.parse(readFileSync(replay.recordsPath, "utf8"))).toEqual([
    { rule: "raw_commit", ruleHash: digest, at: expect.any(String), caught: 2 },
  ]);
  expect(replay.standing()).toEqual({ current: new Set([rule]) });
});

test.each([
  { reason: "all matches were catches", cases: [[2, "catch"]], outcome: [1, 0, 0, 0] },
  { reason: "all matches were allows", cases: [[3, "allow"]], outcome: [0, 1, 0, 0] },
  {
    reason: "a mixed run missed a case",
    cases: [
      [2, "catch"],
      [3, "allow"],
      [5, "catch"],
    ],
    outcome: [1, 1, 1, 0],
  },
  {
    reason: "a mixed run could not evaluate a case",
    cases: [
      [2, "catch"],
      [3, "allow"],
      [4, "allow"],
    ],
    outcome: [1, 1, 0, 1],
  },
] satisfies { reason: string; cases: [number, ReplayExpect][]; outcome: number[] }[])(
  "does not publish replay evidence when $reason",
  async ({ cases, outcome }) => {
    const replay = createReplay(replayEnv(), asyncCatalog);
    const { io, lines } = recordingIo();
    const { code, report } = await replay.run(rule, io, rawCommitCases()(...cases));
    expect(code).toBe(1);
    expect([
      report?.caught,
      report?.allowed,
      report?.missed.length,
      report?.unevaluable.length,
    ]).toEqual(outcome);
    expect(lines.map(([stream]) => stream)).toEqual(["stdout", "stdout"]);
    expect(existsSync(replay.recordsPath)).toBe(false);
  },
);

test("invalid cases leave evidence intact; a failed evaluation removes only that rule's record", async () => {
  const replay = createReplay(replayEnv(), asyncCatalog);
  const cases = rawCommitCases();
  mkdirSync(dirname(replay.recordsPath), { recursive: true });
  const other = {
    rule: "ncm_admit",
    ruleHash: "a".repeat(64),
    at: "2026-01-01T00:00:00.000Z",
    caught: 4,
  };
  const selected = {
    rule: "raw_commit",
    ruleHash: "b".repeat(64),
    at: "2026-01-02T00:00:00.000Z",
    caught: 1,
  };
  const original = JSON.stringify([other, selected]);
  writeFileSync(replay.recordsPath, original);
  const repeated = cases([2, "catch"], [2, "allow"]);
  const invalid = recordingIo();
  expect(await replay.run(rule, invalid.io, repeated)).toEqual({
    code: 2,
    report: null,
  });
  expect(invalid.lines).toEqual([
    ["stderr", `replay: Error: ${repeated}:2: repeated replay case for raw_commit`],
  ]);
  expect(readFileSync(replay.recordsPath, "utf8")).toBe(original);

  const { io, lines } = recordingIo();
  const failed = await replay.run(rule, io, cases([2, "catch"], [3, "allow"], [6, "allow"]));
  expect(failed.code).toBe(1);
  expect(lines).toEqual([
    [
      "stdout",
      "replay raw_commit: 1 caught, 1 allowed, 0 missed, 1 wrongly blocked, 0 unevaluable",
    ],
    ["stdout", `  wrongly blocked: ${join(workspace, "transcript.jsonl")}:6 (expected allow)`],
    ["stdout", "  removed stale record for raw_commit"],
  ]);
  expect(JSON.parse(readFileSync(replay.recordsPath, "utf8"))).toEqual([other]);
});

test("rejects damaged evidence instead of reporting that there are no records", async () => {
  const replay = createReplay(replayEnv(), replayCatalog);
  expect(replay.standing()).toEqual({ current: new Set() });
  mkdirSync(dirname(replay.recordsPath), { recursive: true });
  const damaged = '[{"rule":"raw_commit","ruleHash":"bad","at":"2026-01-01","caught":1}]';
  writeFileSync(replay.recordsPath, damaged);
  const standingReason = `replay records could not be read; families graded block will warn: Error: ${replay.recordsPath}: invalid replay records`;
  const recordsError = `Error: ${replay.recordsPath}: invalid replay records`;
  expect(replay.standing()).toEqual({ state: "unknown", reason: standingReason });
  const { io, lines } = recordingIo();
  const result = await replay.run(rule, io, rawCommitCases()([2, "catch"], [3, "allow"]));
  expect(result.code).toBe(1);
  expect(lines).toEqual([
    [
      "stdout",
      "replay raw_commit: 1 caught, 1 allowed, 0 missed, 0 wrongly blocked, 0 unevaluable",
    ],
    ["stderr", `replay records: ${recordsError}`],
  ]);
  expect(readFileSync(replay.recordsPath, "utf8")).toBe(damaged);
});

test("identifies unreadable replay records in the standing reason", () => {
  const replay = createReplay(replayEnv(), replayCatalog);
  mkdirSync(replay.recordsPath, { recursive: true });
  const standing = replay.standing();
  expect(standing).toMatchObject({ state: "unknown" });
  expect(
    "reason" in standing &&
      standing.reason.startsWith(
        "replay records could not be read; families graded block will warn: ",
      ),
  ).toBe(true);
});

test("identifies unreadable rule sources in the standing reason", () => {
  const source = join(workspace, "unreadable-rule-source");
  mkdirSync(source);
  const catalog: ReplayCatalog = new Map([
    [rule, { ...fixtureEntry, source: pathToFileURL(source) }],
  ]);
  const standing = createReplay(replayEnv(), catalog).standing();
  expect(standing).toMatchObject({ state: "unknown" });
  expect(
    "reason" in standing &&
      standing.reason.startsWith(
        "replay rule hashes could not be read; families graded block will warn: ",
      ),
  ).toBe(true);
});

test("reads only the selected request through the case line and marks errors already observed", async () => {
  const transcript = join(workspace, "transcript.jsonl");
  const cases = join(workspace, "cases.jsonl");
  jsonl(transcript, [
    message("user", "Previous request"),
    message("assistant", [call("old", "git diff")]),
    message("user", [{ type: "text", text: "Inspect the tree" }]),
    message("assistant", [call("a", "git status")]),
    { type: "message", message: { role: "toolResult", toolCallId: "a", isError: true } },
    message("assistant", [call("b", "git log"), { type: "text", text: "Here is the history" }]),
    { type: "message", message: { role: "toolResult", toolCallId: "b", isError: true } },
  ]);
  jsonl(cases, [{ ...replayCases[1], transcript, line: 6 }]);
  let observed: ReplayTrace | undefined;
  const catalog: ReplayCatalog = new Map([
    [
      rule,
      {
        source: fixtureEntry.source,
        async load(hash: string): Promise<ReplayPredicate> {
          const evaluate = await fixtureEntry.load(hash);
          return (trace, c) => {
            observed = trace;
            return evaluate(trace, c);
          };
        },
      },
    ],
  ]);
  await createReplay(replayEnv(), catalog).run(rule, recordingIo().io, cases);
  expect(observed).toEqual({
    prompt: "Inspect the tree",
    finalText: "Here is the history",
    events: [
      { line: 4, toolName: "bash", input: { command: "git status" }, isError: true },
      { line: 6, toolName: "bash", input: { command: "git log" }, isError: false },
    ],
  });
});

test("matching cases cannot publish the old hash after the predicate source changes", async () => {
  const source = join(workspace, "rule.ts");
  writeFileSync(source, "old rule bytes\n");
  const catalog: ReplayCatalog = new Map([
    [
      rule,
      {
        source: pathToFileURL(source),
        async load(hash: string): Promise<ReplayPredicate> {
          const evaluate = await fixtureEntry.load(hash);
          return async (trace, c) => {
            const verdict = await evaluate(trace, c);
            if (verdict === "catch") writeFileSync(source, "new rule bytes\n");
            return verdict;
          };
        },
      },
    ],
  ]);
  const replay = createReplay(replayEnv(), catalog);
  const { io, lines } = recordingIo();
  expect(await replay.run(rule, io, rawCommitCases()([2, "catch"], [3, "allow"]))).toEqual({
    code: 1,
    report: { rule, caught: 1, allowed: 1, missed: [], wronglyBlocked: [], unevaluable: [] },
  });
  expect(lines).toEqual([
    [
      "stdout",
      "replay raw_commit: 1 caught, 1 allowed, 0 missed, 0 wrongly blocked, 0 unevaluable",
    ],
    ["stderr", "replay: rule's source changed during the run: raw_commit"],
  ]);
  expect(existsSync(replay.recordsPath)).toBe(false);
});

test("standing follows each recorded rule's own source and excludes rules outside the catalog", () => {
  const first = join(workspace, "first-rule.ts");
  const second = join(workspace, "second-rule.ts");
  writeFileSync(first, "first rule bytes\n");
  writeFileSync(second, "second rule bytes\n");
  const catalog: ReplayCatalog = new Map([
    [rule, { ...fixtureEntry, source: pathToFileURL(first) }],
    ["ncm_admit", { ...fixtureEntry, source: pathToFileURL(second) }],
  ]);
  const replay = createReplay(replayEnv(), catalog);
  mkdirSync(dirname(replay.recordsPath), { recursive: true });
  const record = {
    rule,
    ruleHash: Bun.CryptoHasher.hash("sha256", readFileSync(first), "hex"),
    at: "2026-01-01T00:00:00.000Z",
    caught: 1,
  };
  writeFileSync(
    replay.recordsPath,
    JSON.stringify([
      record,
      {
        ...record,
        rule: "ncm_admit",
        ruleHash: Bun.CryptoHasher.hash("sha256", readFileSync(second), "hex"),
      },
      { ...record, rule: "repo_state_unreadable" },
    ]),
  );
  expect(replay.standing()).toEqual({ current: new Set([rule, "ncm_admit"]) });
  writeFileSync(second, "edited second rule bytes\n");
  expect(replay.standing()).toEqual({ current: new Set([rule]) });
  rmSync(first);
  expect(replay.standing()).toMatchObject({ state: "unknown" });
});

test.each([
  {
    failure: "has no catalog entry",
    catalog: new Map(),
    error: "replay source: Error: no rule source for raw_commit",
  },
  {
    failure: "has a failing predicate loader",
    catalog: new Map([
      [
        rule,
        {
          source: fixtureEntry.source,
          async load() {
            throw new Error("loader failed");
          },
        },
      ],
    ]),
    error: "replay predicate: Error: loader failed",
  },
] satisfies { failure: string; catalog: ReplayCatalog; error: string }[])(
  "a rule that $failure cannot pass a replay",
  async ({ catalog, error }) => {
    const replay = createReplay(replayEnv(), catalog);
    const path = rawCommitCases()([2, "catch"], [3, "allow"]);
    const transcript = join(workspace, "transcript.jsonl");
    const { io, lines } = recordingIo();
    const result = await replay.run(rule, io, path);
    expect(result.code).toBe(1);
    expect(lines).toEqual([
      ["stderr", error],
      [
        "stdout",
        "replay raw_commit: 0 caught, 0 allowed, 0 missed, 0 wrongly blocked, 2 unevaluable",
      ],
      ["stdout", `  unevaluable: ${transcript}:2 (expected catch)`],
      ["stdout", `  unevaluable: ${transcript}:3 (expected allow)`],
      ["stdout", "  missing caught case"],
      ["stdout", "  missing allowed case"],
    ]);
    expect(result.report?.unevaluable).toEqual([
      { rule, transcript, line: 2, expect: "catch" },
      { rule, transcript, line: 3, expect: "allow" },
    ]);
    expect(existsSync(replay.recordsPath)).toBe(false);
  },
);

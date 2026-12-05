import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import type { ReplayExpect } from "./contract.ts";
import { readRecords, readTrace, replay, ruleHashes } from "./replay.js";

function jsonl(path: string, rows: unknown[]) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function message(role: string, content: unknown) {
  return { type: "message", message: { role, content } };
}

function call(id: string, command: string) {
  return { type: "toolCall", name: "bash", id, arguments: { command } };
}

function rawCommitCases() {
  const transcript = join(workspace, "transcript.jsonl");
  const path = join(workspace, "cases.jsonl");
  jsonl(transcript, [
    message("user", "Inspect the repository"),
    message("assistant", [call("a", "git commit"), call("b", "git status")]),
    message("assistant", [call("c", "git diff")]),
    message("assistant", [{ type: "text", text: "No tool call here" }]),
    message("assistant", [call("d", "git log -1")]),
    message("assistant", [call("e", "git status"), call("f", "git commit --amend")]),
  ]);
  return (...cases: [line: number, expect: ReplayExpect][]) => {
    jsonl(
      path,
      cases.map(([line, expect]) => ({ rule: "raw_commit", transcript, line, expect })),
    );
    return path;
  };
}

test("publishes mixed replay evidence bound to the rule bytes and catches any matching call on a case line", async () => {
  const cases = rawCommitCases();
  const digest = Bun.CryptoHasher.hash(
    "sha256",
    readFileSync(new URL("./predicates.js", import.meta.url)),
    "hex",
  );
  expect(await replay("raw_commit", cases([2, "catch"], [3, "allow"], [6, "catch"]))).toBe(0);
  expect(readRecords()).toEqual([
    { rule: "raw_commit", ruleHash: digest, at: expect.any(String), caught: 2 },
  ]);
  expect(ruleHashes().get("raw_commit")).toBe(digest);
});

test("replays ncm admission with and without an explicit scan target", async () => {
  const transcript = join(workspace, "ncm-transcript.jsonl");
  const cases = join(workspace, "ncm-cases.jsonl");
  jsonl(transcript, [
    message("user", "Check the contracts"),
    message("assistant", [
      { type: "toolCall", name: "ncm", id: "no-target", arguments: { command: "check" } },
    ]),
    message("assistant", [
      {
        type: "toolCall",
        name: "ncm",
        id: "explicit-target",
        arguments: { command: "check", paths: ["."] },
      },
    ]),
  ]);
  jsonl(cases, [
    { rule: "ncm_admit", transcript, line: 2, expect: "catch" },
    { rule: "ncm_admit", transcript, line: 3, expect: "allow" },
  ]);
  expect(await replay("ncm_admit", cases)).toBe(0);
  expect(readRecords()).toMatchObject([{ rule: "ncm_admit", caught: 1 }]);
});

test.each([
  { reason: "all matches were catches", cases: [[2, "catch"]] },
  { reason: "all matches were allows", cases: [[3, "allow"]] },
  {
    reason: "a mixed run missed a case",
    cases: [
      [2, "catch"],
      [3, "allow"],
      [5, "catch"],
    ],
  },
  {
    reason: "a mixed run could not evaluate a case",
    cases: [
      [2, "catch"],
      [3, "allow"],
      [4, "allow"],
    ],
  },
] satisfies { reason: string; cases: [number, ReplayExpect][] }[])(
  "does not publish replay evidence when $reason",
  async ({ cases }) => {
    expect(await replay("raw_commit", rawCommitCases()(...cases))).toBe(1);
    expect(readRecords()).toEqual([]);
  },
);

test("invalid cases leave evidence intact; a failed evaluation removes only that rule's record", async () => {
  const cases = rawCommitCases();
  const directory = join(workspace, "state", "replay");
  mkdirSync(directory);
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
  writeFileSync(join(directory, "records.json"), JSON.stringify([other, selected]));
  expect(await replay("raw_commit", cases([2, "catch"], [2, "allow"]))).toBe(2);
  expect(readRecords()).toEqual([other, selected]);
  expect(await replay("raw_commit", cases([2, "catch"], [3, "allow"], [6, "allow"]))).toBe(1);
  expect(readRecords()).toEqual([other]);
});

test("rejects damaged evidence instead of reporting that there are no records", () => {
  const path = join(workspace, "records.json");
  expect(readRecords(path)).toEqual([]);
  writeFileSync(path, '[{"rule":"raw_commit","ruleHash":"bad","at":"2026-01-01","caught":1}]');
  expect(() => readRecords(path)).toThrow();
});

test("reads only the selected request through the case line and marks errors already observed", () => {
  const transcript = join(workspace, "transcript.jsonl");
  jsonl(transcript, [
    message("user", "Previous request"),
    message("assistant", [call("old", "git diff")]),
    message("user", [{ type: "text", text: "Inspect the tree" }]),
    message("assistant", [call("a", "git status")]),
    { type: "message", message: { role: "toolResult", toolCallId: "a", isError: true } },
    message("assistant", [call("b", "git log"), { type: "text", text: "Here is the history" }]),
    { type: "message", message: { role: "toolResult", toolCallId: "b", isError: true } },
  ]);
  expect(readTrace({ rule: "raw_commit", transcript, line: 6, expect: "allow" })).toEqual({
    prompt: "Inspect the tree",
    finalText: "Here is the history",
    events: [
      { line: 4, toolName: "bash", input: { command: "git status" }, isError: true },
      { line: 6, toolName: "bash", input: { command: "git log" }, isError: false },
    ],
  });
});

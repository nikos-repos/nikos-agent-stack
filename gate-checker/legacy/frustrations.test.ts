import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { appendRecord, frustrationPath, readRecords, validateRecord } from "./frustrations.js";

const caller = { requestId: "request-1", sessionId: "session-1", sessionFile: "session.jsonl" };
const friction = {
  ts: "2026-01-01T00:00:00.000Z",
  agent_id: "worker",
  primary_goal: "run checks",
  complaint: "test failed",
  type: "test",
  severity: "medium",
  evidence: [{ kind: "command", command: "bun test", exit_code: 1, output: "1 failed" }],
};

test("project taxonomy extends the defaults and journal readers see the server's session and request identity", () => {
  const omp = join(workspace, ".omp");
  mkdirSync(omp);
  writeFileSync(
    join(omp, "gates-frustrations.json"),
    '{"types":["gate-design"],"severities":["notice"]}',
  );
  expect(validateRecord(friction, { ...caller, repoRoot: workspace }).ok).toBe(true);
  const result = validateRecord(
    {
      ...friction,
      type: "gate-design",
      severity: "notice",
      request_id: "supplied",
      session_id: "supplied",
      session_file: "supplied",
      source: "auto",
    },
    { ...caller, repoRoot: workspace },
  );
  expect(result.ok).toBe(true);
  expect(appendRecord(result.record)).toEqual({ ok: true });
  expect(readRecords()).toEqual([
    {
      ts: "2026-01-01T00:00:00.000Z",
      agent_id: "worker",
      primary_goal: "run checks",
      complaint: "test failed",
      type: "gate-design",
      severity: "notice",
      evidence: [{ kind: "command", command: "bun test", exit_code: 1, output: "1 failed" }],
      request_id: "request-1",
      session_id: "session-1",
      session_file: "session.jsonl",
      source: "agent",
      repo_root: workspace,
    },
  ]);
});

test("real friction requires evidence; clean turns require the clean declaration and get trusted evidence", () => {
  expect(validateRecord({ ...friction, evidence: [] }, caller).ok).toBe(false);
  expect(
    validateRecord(
      { ...friction, evidence: [{ kind: "snapshot", path: "src/tool.ts", line: 0 }] },
      caller,
    ).ok,
  ).toBe(false);
  const clean = { ...friction, type: "none", complaint: "none", severity: "low" };
  expect(validateRecord({ ...clean, complaint: "a failure" }, caller).ok).toBe(false);
  expect(validateRecord({ ...clean, severity: "medium" }, caller).ok).toBe(false);
  const result = validateRecord(clean, caller);
  expect(result.ok).toBe(true);
  expect(appendRecord(result.record)).toEqual({ ok: true });
  expect(readRecords()).toMatchObject([
    {
      type: "none",
      complaint: "none",
      severity: "low",
      evidence: [{ kind: "gate", event_id: expect.any(String), rule: "clean_turn" }],
    },
  ]);
});

test("retained scratchpad rows can omit a legacy source, but incomplete records are skipped", () => {
  const legacy = {
    ...friction,
    request_id: "first",
    session_id: "session-1",
    session_file: "session.jsonl",
  };
  const auto = { ...legacy, request_id: "second", source: "auto" };
  const invalid = { ...legacy, request_id: "third", evidence: [] };
  const path = frustrationPath();
  writeFileSync(`${path}.1`, JSON.stringify(legacy) + "\n");
  writeFileSync(path, JSON.stringify(invalid) + "\n" + JSON.stringify(auto) + "\n");
  expect(readRecords()).toEqual([legacy, auto]);
});

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { createFrustrations } from "./frustrations.ts";

const caller = (repoRoot: string | null = null) => ({
  requestId: "request-1",
  sessionId: "session-1",
  sessionFile: "session.jsonl",
  repoRoot,
  cwd: workspace,
});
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
  const frustrations = createFrustrations(process.env);
  const omp = join(workspace, ".omp");
  mkdirSync(omp, { recursive: true });
  writeFileSync(
    join(omp, "gates-frustrations.json"),
    '{"types":["gate-design"],"severities":["notice"]}',
  );
  expect(frustrations.taxonomy(workspace)).toEqual({
    types: [
      "tooling",
      "environment",
      "requirements",
      "workflow",
      "test",
      "dependency",
      "performance",
      "other",
      "none",
      "gate-design",
    ],
    severities: ["low", "medium", "high", "blocker", "notice"],
  });
  const result = frustrations.record(
    {
      ...friction,
      type: "gate-design",
      severity: "notice",
      request_id: "supplied",
      session_id: "supplied",
      session_file: "supplied",
      source: "auto",
      repo_root: "supplied",
      cwd: "supplied",
    },
    caller(workspace),
  );
  expect(result.ok).toBe(true);
  expect(frustrations.read()).toEqual({
    records: [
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
        cwd: workspace,
      },
    ],
    malformedLines: 0,
  });
});

test("real friction requires evidence; clean turns require the clean declaration and get trusted evidence", () => {
  const frustrations = createFrustrations(process.env);
  expect(frustrations.record({ ...friction, evidence: [] }, caller())).toEqual({
    ok: false,
    stage: "validation",
    error: "at least one evidence entry is required",
  });
  expect(
    frustrations.record(
      { ...friction, evidence: [{ kind: "snapshot", path: "src/tool.ts", line: 0 }] },
      caller(),
    ),
  ).toEqual({ ok: false, stage: "validation", error: "invalid evidence entry" });
  const clean = {
    ...friction,
    type: "none",
    complaint: "none",
    severity: "low",
    evidence: undefined,
  };
  expect(frustrations.record({ ...clean, complaint: "a failure" }, caller()).ok).toBe(false);
  expect(frustrations.record({ ...clean, severity: "medium" }, caller()).ok).toBe(false);
  expect(frustrations.record(clean, caller()).ok).toBe(true);
  expect(frustrations.read().records).toMatchObject([
    {
      type: "none",
      complaint: "none",
      severity: "low",
      evidence: [{ kind: "gate", event_id: expect.any(String), rule: "clean_turn" }],
    },
  ]);
});

test("retained scratchpad rows can omit a legacy source, but incomplete records are skipped", () => {
  const frustrations = createFrustrations(process.env);
  const legacy = {
    ...friction,
    request_id: "first",
    session_id: "session-1",
    session_file: "session.jsonl",
  };
  const auto = { ...legacy, request_id: "second", source: "auto" };
  const invalid = { ...legacy, request_id: "third", evidence: [] };
  const oldMetadata = { ...legacy, request_id: "fourth", repo_root: false, cwd: ["old"] };
  const invalidSource = { ...legacy, request_id: "fifth", source: "legacy" };
  const path = join(workspace, "old-frustrations.jsonl");
  writeFileSync(`${path}.1`, `${JSON.stringify(legacy)}\n`);
  writeFileSync(
    path,
    `${JSON.stringify(invalid)}\n${JSON.stringify(auto)}\n${JSON.stringify(oldMetadata)}\n${JSON.stringify(invalidSource)}\n{"event":`,
  );
  expect(frustrations.read(path)).toEqual({
    records: [legacy, auto, oldMetadata],
    malformedLines: 1,
  });
  expect(frustrations.read()).toEqual({ records: [], malformedLines: 0 });
});

test("refuses a missing trusted request and distinguishes append failures from validation failures", () => {
  const frustrations = createFrustrations(process.env);
  expect(
    frustrations.record({ ...friction, request_id: "supplied" }, { ...caller(), requestId: null }),
  ).toEqual({
    ok: false,
    stage: "validation",
    error: "request_id is required",
  });
  expect(frustrations.read()).toEqual({ records: [], malformedLines: 0 });
  mkdirSync(frustrations.path, { recursive: true });
  expect(frustrations.record(friction, caller())).toMatchObject({ ok: false, stage: "append" });
});

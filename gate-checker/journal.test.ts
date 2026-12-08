import { expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import type { BranchEntry } from "./contract.ts";
import { journalBranch } from "./fixtures.ts";
import { journal } from "./journal.ts";

const start = {
  version: 1,
  kind: "request_start",
  request_id: "request-1",
  repo_root: "initial-repo",
  baseline_sha: "base",
  baseline_dirty: ["local.ts"],
  baseline_snapshots_hash: "blob",
  policy_fingerprint: "old-policy",
};

function event(kind: string, fields: Record<string, unknown> = {}) {
  return { version: 1, request_id: "request-1", kind, ...fields };
}

/** the session branch omp returns for these journal payloads. */
const branchOf = (events: unknown[]): BranchEntry[] =>
  events.map((data) => ({ type: "custom", customType: "omp.gate-checker.journal", data }));

test("records a versioned entry in legacy key order that restore reads back", () => {
  setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const opened = journal.record("request_start", "request-1", {
    repo_root: "repo",
    baseline_sha: "base",
    baseline_dirty: ["local.ts"],
    baseline_snapshots_hash: "blob",
    policy_fingerprint: "policy",
  });
  const verified = journal.record("verify", "request-1", {
    verify_id: "verify-1",
    root: "repo",
    tree_key: "tree",
    command: "bun test",
    passed: true,
    outcome: "passed",
  });
  setSystemTime();
  expect(journal.entryType).toBe("omp.gate-checker.journal");
  expect(JSON.stringify(verified)).toBe(
    '{"version":1,"kind":"verify","request_id":"request-1","verify_id":"verify-1","root":"repo","tree_key":"tree","command":"bun test","passed":true,"outcome":"passed","ts":1767225600000}',
  );
  expect(journal.restore(branchOf([opened, verified]))).toMatchObject({
    status: "active",
    request_id: "request-1",
    repo_root: "repo",
    verify_ids: ["verify-1"],
  });
});

test("restores active request evidence from its journal, including old and new verification ids", () => {
  const branch = branchOf([
    start,
    event("repository_bound", {
      repo_root: "bound-repo",
      baseline_sha: "bound-base",
      baseline_dirty: [],
      baseline_snapshots_hash: "bound-blob",
      policy_fingerprint: "bound-policy",
    }),
    event("repository_bound", {
      repo_root: "bound-repo",
      baseline_sha: "bound-base",
      baseline_dirty: ["local.ts"],
      baseline_snapshots_hash: "bound-blob",
    }),
    event("continuation", { continuation: 2, failure_hash: "findings" }),
    event("snapshot_unreadable", { path: "src/tool.ts", error: "EACCES" }),
    event("verify", { verify_id: "legacy", outcome: "passed", tree_fingerprint: "older-tree" }),
    event("verify", {
      verify_id: "interrogate:older-tree",
      outcome: "interrogated",
      tree_fingerprint: "older-tree",
    }),
    event("verify", {
      verify_id: "receipt",
      root: "bound-repo",
      tree_key: "tree",
      command: "bun test",
      passed: false,
      outcome: "failed",
    }),
  ]);
  branch.splice(
    1,
    0,
    { type: "custom", customType: "unrelated.plugin", data: { version: 99 } },
    { type: "custom_message", customType: "omp.gate-checker.journal", data: { version: 99 } },
  );
  expect(journal.restore(branch)).toMatchObject({
    status: "active",
    request_id: "request-1",
    repo_root: "bound-repo",
    baseline_sha: "bound-base",
    baseline_dirty: ["local.ts"],
    baseline_snapshots_hash: "bound-blob",
    policy_fingerprint: "bound-policy",
    continuation: 2,
    failure_hash: "findings",
    unreadable_snapshots: [{ path: "src/tool.ts", error: "EACCES" }],
    verify_ids: ["legacy", "interrogate:older-tree", "receipt"],
  });
});

test("restores the shared journal branch with its passed verify receipt", () => {
  expect(journal.restore(journalBranch)).toEqual({
    status: "active",
    reason: null,
    request_id: "request-1",
    repo_root: join("/", "tmp", "gate-fixture-repo"),
    baseline_sha: "a".repeat(40),
    baseline_dirty: ["local.ts"],
    baseline_snapshots_hash: "b".repeat(64),
    policy_fingerprint: "policy-1",
    continuation: 0,
    failure_hash: null,
    verify_ids: ["verify-1"],
    unreadable_snapshots: [],
    outcome: null,
    release_reason: null,
  });
});

test("skips sparse holes and null entries before a journal branch", () => {
  const branch: unknown[] = [];
  branch.length = 1;
  branch.push(null, ...journalBranch);
  expect(journal.restore(branch as unknown as BranchEntry[])).toEqual(
    journal.restore(journalBranch),
  );
});

test("requires a baseline blob reference only when a request is still active", () => {
  const noBlob = { ...start, baseline_snapshots_hash: undefined };
  expect(journal.restore(branchOf([noBlob]))).toMatchObject({
    status: "recovery_required",
    request_id: "request-1",
    baseline_sha: "base",
  });
  expect(
    journal.restore(
      branchOf([
        noBlob,
        event("terminal", { outcome: "released_with_failures", release_reason: "stalemate" }),
      ]),
    ),
  ).toMatchObject({
    status: "terminal",
    outcome: "released_with_failures",
    release_reason: "stalemate",
  });
});

test("a malformed record, a partial receipt or an event from another request requires a fresh request to recover", () => {
  for (const invalid of [
    null,
    { ...event("continuation", { continuation: 2 }), version: 2 },
    event("verify", {
      verify_id: "partial",
      outcome: "passed",
      tree_fingerprint: "older-tree",
      tree_key: "tree",
    }),
    event("continuation", { request_id: "other-request", continuation: 9 }),
  ]) {
    const broken = [
      start,
      event("continuation", { continuation: 1 }),
      invalid,
      event("terminal", { outcome: "passed" }),
    ];
    expect(journal.restore(branchOf(broken.slice(0, 3)))).toMatchObject({
      status: "recovery_required",
      request_id: "request-1",
      continuation: 0,
    });
    expect(journal.restore(branchOf(broken))).toMatchObject({
      status: "recovery_required",
      request_id: "request-1",
      outcome: null,
    });
    expect(
      journal.restore(branchOf([...broken, { ...start, request_id: "request-2" }])),
    ).toMatchObject({
      status: "active",
      request_id: "request-2",
      continuation: 0,
      verify_ids: [],
    });
  }
});

test("every request_start opens a fresh request without carrying the open one over", () => {
  const open = [
    start,
    event("continuation", { continuation: 2, failure_hash: "findings" }),
    event("verify", { verify_id: "legacy", outcome: "passed", tree_fingerprint: "older-tree" }),
  ];
  expect(journal.restore(branchOf([...open, { ...start, request_id: "request-2" }]))).toMatchObject(
    {
      status: "active",
      request_id: "request-2",
      continuation: 0,
      failure_hash: null,
      verify_ids: [],
    },
  );
  expect(
    journal.restore(branchOf([...open, { ...start, request_id: "request-2", version: 2 }])),
  ).toMatchObject({ status: "recovery_required", request_id: null, baseline_sha: null });
});

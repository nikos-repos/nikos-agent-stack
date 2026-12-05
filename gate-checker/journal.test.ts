import { expect, test } from "bun:test";
import { journalfrombranch, reducejournal } from "./journal.js";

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

function event(kind: string, fields = {}) {
  return { version: 1, request_id: "request-1", kind, ...fields };
}

test("restores active request evidence from its journal, including old and new verification ids", () => {
  const entries = [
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
      verify_id: "receipt",
      root: "bound-repo",
      tree_key: "tree",
      command: "bun test",
      passed: false,
      outcome: "failed",
    }),
  ];
  const branch = entries.map((data: unknown) => ({
    type: "custom",
    customType: "omp.gate-checker.journal",
    data,
  }));
  branch.splice(1, 0, { type: "custom", customType: "unrelated.plugin", data: { version: 99 } });
  expect(journalfrombranch(branch)).toMatchObject({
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
    verify_ids: ["legacy", "receipt"],
  });
});

test("requires a baseline blob reference only when a request is still active", () => {
  const noBlob = { ...start, baseline_snapshots_hash: undefined };
  expect(reducejournal([noBlob])).toMatchObject({
    status: "recovery_required",
    request_id: "request-1",
    baseline_sha: "base",
  });
  expect(
    reducejournal([
      noBlob,
      event("terminal", { outcome: "released_with_failures", release_reason: "stalemate" }),
    ]),
  ).toMatchObject({
    status: "terminal",
    outcome: "released_with_failures",
    release_reason: "stalemate",
  });
});

test("a partial receipt or an event from another request requires a fresh request to recover", () => {
  for (const invalid of [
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
    expect(reducejournal(broken.slice(0, 3))).toMatchObject({
      status: "recovery_required",
      request_id: "request-1",
      continuation: 0,
    });
    expect(reducejournal(broken)).toMatchObject({
      status: "recovery_required",
      request_id: "request-1",
      outcome: null,
    });
    expect(reducejournal([...broken, { ...start, request_id: "request-2" }])).toMatchObject({
      status: "active",
      request_id: "request-2",
      continuation: 0,
      verify_ids: [],
    });
  }
});

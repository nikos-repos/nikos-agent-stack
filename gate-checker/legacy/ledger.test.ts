import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { append, ledgerPath, read, summarize } from "./ledger.js";

test("returns retained rows in append order and skips non-object and torn rows", () => {
  const path = ledgerPath();
  const options = { maxBytes: 1 };
  append("no_git", { session_id: "session-1", request_id: "request-1" }, path, options);
  append(
    "inline_flag",
    { session_id: "session-1", request_id: "request-2", rule: "unfinished_code_marker" },
    path,
    options,
  );
  append(
    "gate_eval",
    { session_id: "session-2", request_id: "request-3", verify_id: "receipt-3" },
    path,
    options,
  );
  appendFileSync(path, '[]\n{"event":');

  expect(read()).toEqual({
    malformedLines: 2,
    records: [
      {
        ts: expect.any(String),
        event: "inline_flag",
        session_id: "session-1",
        request_id: "request-2",
        rule: "unfinished_code_marker",
      },
      {
        ts: expect.any(String),
        event: "gate_eval",
        session_id: "session-2",
        request_id: "request-3",
        verify_id: "receipt-3",
      },
    ],
  });
});

test("does not return partial ledger totals when a retained generation cannot be read", () => {
  expect(read()).toEqual({ records: [], malformedLines: 0 });
  append("no_git", { session_id: "session-1", request_id: "request-1" });
  mkdirSync(`${ledgerPath()}.1`);
  expect(() => read()).toThrow();
});

test("reports forced continuations, releases, cap rate, and inline flags separately", () => {
  expect(
    summarize({
      malformedLines: 2,
      records: [
        {
          event: "gate_eval",
          forced: true,
          rules: ["verify_command_failed", "unfinished_code_marker"],
        },
        { event: "gate_eval", forced: false, rules: ["verify_command_failed"] },
        { event: "inline_flag", rule: "unfinished_code_marker" },
        { event: "chain_end", outcome: "resolved" },
        {
          event: "chain_end",
          outcome: "released_with_failures",
          release_reason: "continuation_cap",
        },
        { event: "no_git" },
      ],
    }),
  ).toEqual({
    chains: 2,
    resolved: 1,
    continuations: 1,
    capHits: 1,
    capHitRate: 0.5,
    releasedWithFailures: 1,
    releasedByReason: { continuation_cap: 1 },
    inlineFlags: 1,
    no_git_runs: 1,
    byRule: { verify_command_failed: 2, unfinished_code_marker: 1 },
    inlineByRule: { unfinished_code_marker: 1 },
    malformedLines: 2,
  });
});

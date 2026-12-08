import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { createLedger } from "./ledger.ts";

function padGeneration(path: string): void {
  const row = readFileSync(path, "utf8");
  const padding = " ".repeat(16 * 1024 * 1024 - Buffer.byteLength(row));
  writeFileSync(path, `${row.slice(0, -1)}${padding}\n`);
}

test("returns retained rows in append order and skips non-object and torn rows", () => {
  const ledger = createLedger(process.env);
  ledger.append("no_git", { session_id: "session-1", request_id: "request-1" });
  padGeneration(ledger.path);
  ledger.append("inline_flag", {
    session_id: "session-1",
    request_id: "request-2",
    rule: "unfinished_code_marker",
  });
  padGeneration(ledger.path);
  ledger.append("gate_eval", {
    session_id: "session-2",
    request_id: "request-3",
    verify_id: "receipt-3",
  });
  appendFileSync(ledger.path, '[]\n{"event":');

  expect(ledger.read()).toEqual({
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
  const ledger = createLedger(process.env);
  expect(ledger.read()).toEqual({ records: [], malformedLines: 0 });
  ledger.append("no_git", { session_id: "session-1", request_id: "request-1" });
  mkdirSync(`${ledger.path}.1`);
  expect(() => ledger.read()).toThrow();
});

test("reports forced continuations, releases, cap rate, and inline flags separately", () => {
  const ledger = createLedger(process.env);
  expect(
    ledger.summarize({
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

test("reads an explicit ledger path and keeps unenveloped rows unchanged", () => {
  const ledger = createLedger(process.env);
  const path = join(workspace, "cli-ledger.jsonl");
  const cliLedger = createLedger({ OMP_GATE_LEDGER: path });
  cliLedger.append("lease_release", { reason: "manual" });
  appendFileSync(path, '{}\n{"event":"no_git"}\n');

  expect(ledger.read(path)).toEqual({
    records: [
      { ts: expect.any(String), event: "lease_release", reason: "manual" },
      {},
      { event: "no_git" },
    ],
    malformedLines: 0,
  });
  expect(ledger.read()).toEqual({ records: [], malformedLines: 0 });
});

import { expect, test } from "bun:test";
import { policyFor } from "./config.js";
import type { ReplayRecord } from "./contract.ts";
import { release, settle, statusText, unproven } from "./settlement.ts";

const statusOptions = { hasGit: true, continuationCount: 1, maxContinuations: 3 };
const verifyFailure = { gate: "verify", rule: "verify_failed", detail: "verification failed" };
const missingManifest = { gate: "citation", rule: "subagent_missing_manifest", detail: "no manifest" };
const record = (rule: string, ruleHash: string): ReplayRecord => ({ rule, ruleHash, at: "2026-01-01T00:00:00Z", caught: 1 });

test("a satisfied stop keeps the git and no-git pass statuses", () => {
  const settlement = settle([], policyFor("medium"), [], new Map());
  expect([settlement.state, statusText(settlement, statusOptions), statusText(settlement, { ...statusOptions, hasGit: false })])
    .toEqual(["satisfied", "✓ gates passed", "✓ gates passed · low: no git"]);
});

test("a block family needs a current record for every rule, not just the one found", () => {
  const policy = policyFor("medium");
  const hashes = new Map([["verify_failed", "verify-hash"], ["no_test_run", "no-test-hash"]]);
  const verified = record("verify_failed", "verify-hash");
  for (const records of [[verified], [verified, record("no_test_run", "stale-hash")]]) {
    const unknown = settle([verifyFailure], policy, records, hashes);
    expect({ ...unknown, unproven: unproven(policy, records, hashes).has("verify"), status: statusText(unknown, statusOptions) })
      .toEqual({
        state: "unknown", blocking: [], unsettled: [{ ...verifyFailure, severity: "warn" }],
        unproven: true, status: "⚠ 1 unsettled finding(s): verify_failed",
      });
    expect(statusText(unknown, { ...statusOptions, hasGit: false })).toBe("⚠ 1 unsettled finding(s): verify_failed · low: no git");
  }

  const records = [verified, record("no_test_run", "no-test-hash")];
  const contradicted = settle([verifyFailure], policy, records, hashes);
  expect({ ...contradicted, unproven: unproven(policy, records, hashes).has("verify"), status: statusText(contradicted, statusOptions) })
    .toEqual({
      state: "contradicted", blocking: [{ ...verifyFailure, severity: "block" }], unsettled: [],
      unproven: false, status: "⚠ 1 gate failure(s) — forcing continuation (1/3)",
    });
});

test("a released stop keeps its findings and names the unresolved rules", () => {
  const contradicted = settle([{ ...missingManifest, severity: "block" }, verifyFailure], policyFor("medium"), [], new Map());
  const blocking = structuredClone(contradicted.blocking);
  const unsettled = structuredClone(contradicted.unsettled);
  const released = release(contradicted);
  expect(released).toEqual({ state: "released", blocking, unsettled });
  expect(statusText(released, { ...statusOptions, releaseReason: "stalemate" }))
    .toBe("⚠ 1 failure(s) — released with failures (stalemate): subagent_missing_manifest; 1 unsettled finding(s): verify_failed");
  expect(statusText(released, { ...statusOptions, releaseReason: "continuation_cap" }))
    .toBe("⚠ 1 failures — released with failures (continuation cap): subagent_missing_manifest; 1 unsettled finding(s): verify_failed");
});

test("a manifest warning stays a warning at medium but blocks at high with current replay", () => {
  const warning = { ...missingManifest, severity: "warn" } as const;
  const hashes = new Map([[warning.rule, "manifest-hash"]]);
  const records = [record(warning.rule, "manifest-hash")];
  expect(["medium", "high"].map((level) => settle([warning], policyFor(level), records, hashes)))
    .toEqual([
      { state: "unknown", blocking: [], unsettled: [warning] },
      { state: "contradicted", blocking: [{ ...warning, severity: "block" }], unsettled: [] },
    ]);
});

test("policy off drops a mapped finding, warn downgrades it, and unmapped defaults to block", () => {
  const unmapped = { gate: "risk", rule: "unmapped", detail: "no policy family" };
  const settlement = settle([missingManifest, verifyFailure, unmapped], policyFor("low"), [], new Map());
  expect(settlement).toEqual({ state: "contradicted", blocking: [unmapped], unsettled: [{ ...verifyFailure, severity: "warn" }] });
});

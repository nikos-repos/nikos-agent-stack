import { expect, test } from "bun:test";
import type { Finding } from "./contract.ts";
import { release, settle, statusText, unproven } from "./settlement.ts";

const policy = {
  completion: "block",
  citation: "block",
  snapshot: "warn",
  manifest: "auto",
  subagentClaim: "block",
  verify: "block",
  complexity: "warn",
  commit: "off",
  runtime: "block",
} as const;
const hashes = new Map([
  ["claimed_edit_not_in_diff", "a".repeat(64)],
  ["test_claim_unverified", "b".repeat(64)],
]);
const record = (rule: string, ruleHash: string) => ({
  rule,
  ruleHash,
  at: "2026-01-01T00:00:00Z",
  caught: 1,
});
const claim: Finding = { rule: "claimed_edit_not_in_diff", detail: "claimed `src/a.ts`" };
const failed: Finding = { rule: "verify_command_failed", detail: "exited 1" };
const options = { hasGit: true, continuationCount: 1, maxContinuations: 3 };
// a status that is not a pass and names each part: a count, rules, progress or a release reason.
const reports = (text: string, ...parts: string[]) => {
  expect(text).not.toContain("passed");
  for (const part of parts) expect(text).toContain(part);
};

test("a block family blocks only while every rule in it has a current replay record; no other family needs one", () => {
  const current = [
    record("claimed_edit_not_in_diff", "a".repeat(64)),
    record("test_claim_unverified", "b".repeat(64)),
  ];
  const stale = [
    record("claimed_edit_not_in_diff", "a".repeat(64)),
    record("test_claim_unverified", "c".repeat(64)),
  ];
  expect(settle([claim], policy, current, hashes).state).toBe("contradicted");
  expect(settle([claim], policy, current.slice(0, 1), hashes)).toMatchObject({
    state: "unknown",
    unsettled: [{ severity: "warn" }],
  });
  expect(settle([claim], policy, stale, hashes).state).toBe("unknown");
  // warn (snapshot, complexity), auto (manifest) and off (commit) families are never waiting on evidence.
  expect(unproven(policy, current.slice(0, 1), hashes)).toEqual(
    new Set(["completion", "citation", "subagentClaim", "verify", "runtime"]),
  );
});

test("family policy drops off findings and warns for warn whatever their severity; auto and unmapped rules keep theirs, block by default", () => {
  const findings: Finding[] = [
    { rule: "uncommitted_changes", detail: "dirty", severity: "block" },
    { rule: "unknown_snapshot_tag", detail: "tag", severity: "block" },
    { rule: "subagent_no_changed_files_list", detail: "no manifest", severity: "warn" },
    { rule: "subagent_no_changed_files_list", detail: "contradicted", severity: "block" },
    { rule: "unmapped_rule", detail: "unmapped" },
  ];
  const settlement = settle(findings, policy, [], new Map());
  expect(settlement.unsettled.map(({ detail, severity }) => [detail, severity])).toEqual([
    ["tag", "warn"],
    ["no manifest", "warn"],
  ]);
  expect(settlement.blocking.map(({ detail }) => detail)).toEqual(["contradicted", "unmapped"]);
});

test("only a satisfied stop has a pass status; the others name their count and rules", () => {
  expect(statusText(settle([], policy, [], hashes), options)).toBe("✓ gates passed");
  expect(statusText(settle([], policy, [], hashes), { ...options, hasGit: false })).toBe(
    "✓ gates passed · low: no git",
  );
  reports(
    statusText({ state: "unknown", blocking: [], unsettled: [claim, failed] }, options),
    " 2 ",
    "claimed_edit_not_in_diff",
    "verify_command_failed",
  );
  reports(
    statusText({ state: "contradicted", blocking: [claim, failed], unsettled: [] }, options),
    " 2 ",
    "1/3",
  );
});

test("a released stop keeps its findings and names the unresolved rules with the release reason", () => {
  const released = release({ state: "contradicted", blocking: [claim, failed], unsettled: [] });
  expect(released).toEqual({ state: "released", blocking: [claim, failed], unsettled: [] });
  reports(
    statusText(released, { ...options, releaseReason: "stalemate" }),
    " 2 ",
    "stalemate",
    "claimed_edit_not_in_diff",
    "verify_command_failed",
  );
  reports(
    statusText(released, { ...options, releaseReason: "continuation_cap" }),
    " 2 ",
    "continuation cap",
    "claimed_edit_not_in_diff",
    "verify_command_failed",
  );
});

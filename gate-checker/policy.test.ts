import { expect, test } from "bun:test";
import type { ReplayRule, ReplayStanding } from "./contract.ts";
import { findings, replayCatalog } from "./fixtures.ts";
import { createPolicy } from "./policy.ts";

const toolStanding: ReplayStanding = { current: new Set(replayCatalog.keys()) };
const options = { hasGit: true, continuationCount: 1, maxContinuations: 3 };
const claim = findings.find(({ rule }) => rule === "claimed_edit_not_in_diff")!;
const failed = findings.find(({ rule }) => rule === "verify_command_failed")!;

test("applies the documented engagement policy at each level", () => {
  const levels = ["off", "lo", "med", "hi"] as const;
  const families = [
    "completion",
    "citation",
    "snapshot",
    "manifest",
    "subagentClaim",
    "verify",
    "complexity",
    "commit",
    "runtime",
  ] as const;
  expect(
    levels.map((level) => {
      const policy = createPolicy(level, toolStanding);
      return [
        policy.level,
        policy.enabled,
        policy.inline,
        ...families.map((family) => policy.mode(family)),
      ];
    }),
  ).toEqual([
    ["off", false, false, "off", "off", "off", "off", "off", "off", "off", "off", "off"],
    ["lo", true, true, "warn", "warn", "off", "off", "warn", "warn", "warn", "off", "warn"],
    ["med", true, true, "block", "block", "warn", "auto", "block", "auto", "warn", "off", "block"],
    [
      "hi",
      true,
      true,
      "block",
      "block",
      "block",
      "block",
      "block",
      "auto",
      "warn",
      "block",
      "block",
    ],
  ]);
});

test("a block family blocks only while every rule in it has current replay", () => {
  const full = createPolicy("med", {
    current: new Set<ReplayRule>(["claimed_edit_not_in_diff", "test_claim_unverified"]),
  });
  const partial = createPolicy("med", {
    current: new Set<ReplayRule>(["claimed_edit_not_in_diff"]),
  });
  expect(full.familyOf("claimed_edit_not_in_diff")).toBe("citation");
  expect(full.settle([{ ...claim, severity: "warn" }])).toEqual({
    state: "contradicted",
    blocking: [
      {
        rule: "claimed_edit_not_in_diff",
        detail: "assistant text claims modification of `src/lexer.ts`",
        severity: "block",
      },
    ],
    unsettled: [],
  });
  expect(full.unproven).toEqual(new Set(["completion", "subagentClaim", "runtime"]));
  expect(partial.settle([claim])).toMatchObject({
    state: "unknown",
    unsettled: [{ severity: "warn" }],
  });
  expect(partial.unproven).toEqual(new Set(["completion", "citation", "subagentClaim", "runtime"]));
});

test("drops off findings, warns for warn, and keeps auto and risk severities", () => {
  const settlement = createPolicy("med", toolStanding).settle([
    { rule: "uncommitted_changes", detail: "dirty", severity: "block" },
    { rule: "unknown_snapshot_tag", detail: "tag", severity: "block" },
    { rule: "subagent_no_changed_files_list", detail: "no manifest", severity: "warn" },
    { rule: "subagent_no_changed_files_list", detail: "contradicted", severity: "block" },
    { rule: "subagent_no_changed_files_list", detail: "missing" },
    { rule: "verify_command_failed", detail: "exited non-zero" },
    { rule: "no_verify_command", detail: "no command", severity: "warn" },
    { rule: "risk.dependencies", detail: "dependency advisory", severity: "warn" },
    { rule: "risk.ownership", detail: "ownership advisory" },
  ]);
  expect(settlement.state).toBe("contradicted");
  expect(settlement.unsettled.map(({ detail, severity }) => [detail, severity])).toEqual([
    ["tag", "warn"],
    ["no manifest", "warn"],
    ["no command", "warn"],
    ["dependency advisory", "warn"],
  ]);
  expect(settlement.blocking.map(({ detail }) => detail)).toEqual([
    "contradicted",
    "missing",
    "exited non-zero",
    "ownership advisory",
  ]);
});

test("only a satisfied stop has a pass status; unresolved stops show counts and rules", () => {
  const policy = createPolicy("med", toolStanding);
  const satisfied = policy.settle([]);
  expect(satisfied).toEqual({ state: "satisfied", blocking: [], unsettled: [] });
  expect(policy.statusText(satisfied, options)).toBe("✓ gates passed");
  expect(policy.statusText(satisfied, { ...options, hasGit: false })).toBe(
    "✓ gates passed · low: no git",
  );
  const unknown = policy.settle([claim, { ...failed, severity: "warn" }]);
  expect(policy.statusText(unknown, options)).toBe(
    "⚠ 2 unsettled finding(s): claimed_edit_not_in_diff, verify_command_failed",
  );
  expect(policy.statusText(unknown, { ...options, hasGit: false })).toBe(
    "⚠ 2 unsettled finding(s): claimed_edit_not_in_diff, verify_command_failed · low: no git",
  );
  expect(
    policy.statusText({ state: "contradicted", blocking: [claim, failed], unsettled: [] }, options),
  ).toBe("⚠ 2 gate failure(s) — forcing continuation (1/3)");
});

test("releases without regrading and names the unresolved findings and release reason", () => {
  const policy = createPolicy("med", toolStanding);
  const advisory = {
    rule: "risk.dependencies",
    detail: "dependency advisory",
    severity: "warn",
  } as const;
  const released = policy.release({
    state: "contradicted",
    blocking: [claim, failed],
    unsettled: [advisory],
  });
  expect(released).toEqual({ state: "released", blocking: [claim, failed], unsettled: [advisory] });
  expect(policy.statusText(released, { ...options, releaseReason: "stalemate" })).toBe(
    "⚠ 2 failure(s) — released with failures (stalemate): claimed_edit_not_in_diff, verify_command_failed; 1 unsettled finding(s): risk.dependencies",
  );
  expect(policy.statusText(released, { ...options, releaseReason: "continuation_cap" })).toBe(
    "⚠ 2 failures — released with failures (continuation cap): claimed_edit_not_in_diff, verify_command_failed; 1 unsettled finding(s): risk.dependencies",
  );
});

test("describes nominal modes, missing commands, and the off level", () => {
  expect(createPolicy("off", toolStanding).describe(null, null)).toBe(
    "gates: OFF\n  nothing is checked; the request journal still opens and closes each request.\n  re-enable with /gates enable med",
  );
  const med = createPolicy("med", toolStanding);
  expect(med.describe(null, null)).toBe(
    [
      "gates: MED",
      "  stubs / TODOs in added lines    blocks",
      "  claims not matching the diff    blocks",
      "  subagent manifest               warns or blocks by diff",
      "  subagent claims vs diff         blocks",
      "  snapshot tag references         warns",
      "  test suite must pass            warns until a verify command is configured",
      "  complexity linter               unmeasured (no complexity command set)",
      "  work must be committed          off",
      "  gate integrity failures         blocks",
      "  runaway protection              always on (stalemate abort + cap 3)",
    ].join("\n"),
  );
  expect(med.describe("bun test", "node measure.js")).toContain(
    "  test suite must pass            blocks on failure (bun test); config problems warn\n  complexity linter               warn (node measure.js)",
  );
  expect(createPolicy("lo", toolStanding).describe(null, null)).toContain(
    "  test suite must pass            off (no verify command set)",
  );
});

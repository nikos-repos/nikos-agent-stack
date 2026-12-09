import type {
  CreatePolicy,
  Family,
  Finding,
  GateRule,
  Level,
  Mode,
  Policy,
  ReplayStanding,
} from "./contract.ts";

type FamilyModes = Record<Family, Mode>;

/**
 * @cc [label:product] gate.verify-grade
 * The verify family grades `auto` at med and hi, outside the replay requirement: its findings report the
 * repository's own command, not a judgment predicate replay could prove. Each verify finding carries its severity
 * by who can fix it. A run that fails, times out, or changes the tree blocks, so the agent gets the failure back;
 * a refused, unstartable, unresolvable, or missing command warns, because only the user can configure it.
 */
const levelModes: Record<Level, FamilyModes> = {
  off: {
    completion: "off",
    citation: "off",
    snapshot: "off",
    manifest: "off",
    subagentClaim: "off",
    verify: "off",
    complexity: "off",
    commit: "off",
    runtime: "off",
  },
  lo: {
    completion: "warn",
    citation: "warn",
    snapshot: "off",
    manifest: "off",
    subagentClaim: "warn",
    verify: "warn",
    complexity: "warn",
    commit: "off",
    runtime: "warn",
  },
  med: {
    completion: "block",
    citation: "block",
    snapshot: "warn",
    manifest: "auto",
    subagentClaim: "block",
    verify: "auto",
    complexity: "warn",
    commit: "off",
    runtime: "block",
  },
  hi: {
    completion: "block",
    citation: "block",
    snapshot: "block",
    manifest: "block",
    subagentClaim: "block",
    verify: "auto",
    complexity: "warn",
    commit: "block",
    runtime: "block",
  },
};

const ruleFamilies: Record<GateRule, Family> = {
  unfinished_code_marker: "completion",
  claimed_edit_not_in_diff: "citation",
  test_claim_unverified: "citation",
  unknown_snapshot_tag: "snapshot",
  subagent_no_changed_files_list: "manifest",
  subagent_listed_file_not_in_diff: "subagentClaim",
  subagent_claimed_edit_not_in_diff: "subagentClaim",
  subagent_test_claim_unverified: "subagentClaim",
  verify_command_failed: "verify",
  no_verify_command: "verify",
  complexity_check_failed: "complexity",
  uncommitted_changes: "commit",
  gate_state_unrecoverable: "runtime",
  repo_state_unreadable: "runtime",
  hardcoded_home_path: "completion",
};

function isGateRule(rule: string): rule is GateRule {
  return Object.hasOwn(ruleFamilies, rule);
}

/**
 * @cc [label:product] gate.unproven-families
 * Only policy-blocked families need proof; one missing or stale rule record leaves the whole family unproven.
 */
function unprovenFamilies(modes: FamilyModes, { current }: ReplayStanding): ReadonlySet<Family> {
  const families = new Set<Family>();
  for (const rule in ruleFamilies) {
    if (!isGateRule(rule)) continue;
    const family = ruleFamilies[rule];
    if (modes[family] === "block" && !current.has(rule)) families.add(family);
  }
  return families;
}

/**
 * @cc [label:product] gate.settlement-release
 * Releasing a stop changes its state without clearing or regrading its findings.
 */
const release: Policy["release"] = (settlement) => ({ ...settlement, state: "released" });

function ruleNames(findings: Finding[]): string {
  const rules = new Set<Finding["rule"]>();
  for (const { rule } of findings) rules.add(rule);
  return [...rules].join(", ");
}

/**
 * @cc [label:product] gate.settlement-status
 * Only a satisfied stop has a pass status. Unknown and released stops report the affected count and rule names.
 */
const statusText: Policy["statusText"] = (settlement, options) => {
  const { blocking, unsettled } = settlement;
  switch (settlement.state) {
    case "satisfied":
      return options.hasGit ? "✓ gates passed" : "✓ gates passed · low: no git";
    case "contradicted":
      return `⚠ ${blocking.length} gate failure(s) — forcing continuation (${options.continuationCount}/${options.maxContinuations})`;
    case "unknown":
      return `⚠ ${unsettled.length} unsettled finding(s): ${ruleNames(unsettled)}${options.hasGit ? "" : " · low: no git"}`;
    case "released": {
      const rules = `${ruleNames(blocking)}${unsettled.length ? `; ${unsettled.length} unsettled finding(s): ${ruleNames(unsettled)}` : ""}`;
      if (options.releaseReason === "continuation_cap")
        return `⚠ ${blocking.length} failures — released with failures (continuation cap): ${rules}`;
      const reason = options.releaseReason === "stalemate" ? " (stalemate)" : "";
      return `⚠ ${blocking.length} failure(s) — released with failures${reason}: ${rules}`;
    }
  }
};

const modeText: Record<Mode, string> = {
  block: "blocks",
  warn: "warns",
  auto: "warns or blocks by diff",
  off: "off",
};

function describeVerify(mode: Mode, command: string | null): string {
  if (mode === "warn") return command ? `warns (${command})` : "off (no verify command set)";
  return command
    ? `blocks on failure (${command}); config problems warn`
    : "warns until a verify command is configured";
}

export const createPolicy: CreatePolicy = (level, standing) => {
  const modes = levelModes[level];
  const enabled = level !== "off";
  let unproven: ReadonlySet<Family> | undefined;
  const getUnproven = () => (unproven ??= unprovenFamilies(modes, standing));

  /**
   * @cc [label:product] gate.settlement-grading
   * Family policy drops off findings and warns for warn regardless of supplied severity. Block
   * blocks regardless of supplied severity only while every rule in the family has current replay;
   * otherwise it warns. Auto and risk advisories keep their supplied severity (default block).
   */
  const settle: Policy["settle"] = (findings) => {
    const blocking: Finding[] = [];
    const unsettled: Finding[] = [];
    for (const finding of findings) {
      const family = isGateRule(finding.rule) ? ruleFamilies[finding.rule] : undefined;
      const mode = family === undefined ? "auto" : modes[family];
      if (mode === "off") continue;
      if (mode === "auto") {
        (finding.severity === "warn" ? unsettled : blocking).push(finding);
        continue;
      }
      const severity =
        mode === "warn" || (family !== undefined && getUnproven().has(family)) ? "warn" : "block";
      (severity === "warn" ? unsettled : blocking).push(
        finding.severity === severity ? finding : { ...finding, severity },
      );
    }
    return {
      state: blocking.length ? "contradicted" : unsettled.length ? "unknown" : "satisfied",
      blocking,
      unsettled,
    };
  };

  const describe: Policy["describe"] = (verifyCommand, complexityCmd) => {
    if (!enabled)
      return [
        "gates: OFF",
        "  nothing is checked; the request journal still opens and closes each request.",
        "  re-enable with /gates enable med",
      ].join("\n");
    return [
      `gates: ${level.toUpperCase()}`,
      `  stubs / TODOs in added lines    ${modeText[modes.completion]}`,
      `  claims not matching the diff    ${modeText[modes.citation]}`,
      `  subagent manifest               ${modeText[modes.manifest]}`,
      `  subagent claims vs diff         ${modeText[modes.subagentClaim]}`,
      `  snapshot tag references         ${modeText[modes.snapshot]}`,
      `  test suite must pass            ${describeVerify(modes.verify, verifyCommand)}`,
      `  complexity linter               ${complexityCmd ? `warn (${complexityCmd})` : "unmeasured (no complexity command set)"}`,
      `  work must be committed          ${modeText[modes.commit]}`,
      `  gate integrity failures         ${modeText[modes.runtime]}`,
      "  runaway protection              always on (stalemate abort + cap 3)",
    ].join("\n");
  };

  return {
    level,
    enabled,
    inline: enabled,
    mode: (family) => modes[family],
    familyOf: (rule) => ruleFamilies[rule],
    get unproven() {
      return getUnproven();
    },
    settle,
    release,
    statusText,
    describe,
  };
};

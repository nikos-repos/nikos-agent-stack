import { RULE_FAMILY } from "./config.js";
import type { Finding, ReplayRecord, Settlement } from "./contract.ts";

type RuleFamily = (typeof RULE_FAMILY)[string];
type Policy = Record<RuleFamily, "off" | "warn" | "block" | "auto">;
type StatusOptions = {
  hasGit: boolean;
  continuationCount: number;
  maxContinuations: number;
  releaseReason?: "stalemate" | "continuation_cap";
};

/**
 * @cc [label:product] gate.unproven-families
 * Only policy-blocked families need proof; one missing or stale rule record leaves the whole family unproven.
 */
export function unproven(
  policy: Policy,
  records: ReplayRecord[],
  ruleHashes: Map<string, string>,
): Set<RuleFamily> {
  const current = new Set<string>();
  for (const { rule, ruleHash } of records) {
    const hash = ruleHashes.get(rule);
    if (hash !== undefined && hash === ruleHash) current.add(rule);
  }

  const families = new Set<RuleFamily>();
  for (const rule in RULE_FAMILY) {
    if (!Object.hasOwn(RULE_FAMILY, rule)) continue;
    const family = RULE_FAMILY[rule];
    if (policy[family] === "block" && !current.has(rule)) families.add(family);
  }
  return families;
}

/**
 * @cc [label:product] gate.settlement-grading
 * Family policy drops off findings, warns for warn, and blocks for block regardless of supplied severity;
 * block downgrades only when a family lacks current replay for every rule. Auto and unmapped rules
 * keep their supplied severity (default block).
 */
export function settle(
  findings: Finding[],
  policy: Policy,
  records: ReplayRecord[],
  ruleHashes: Map<string, string>,
): Settlement {
  const blocking: Finding[] = [];
  const unsettled: Finding[] = [];
  let unprovenFamilies: Set<RuleFamily> | undefined;
  for (const finding of findings) {
    const family = Object.hasOwn(RULE_FAMILY, finding.rule) ? RULE_FAMILY[finding.rule] : undefined;
    const mode = family === undefined ? "auto" : policy[family];
    if (mode === "off") continue;
    if (mode === "auto") {
      (finding.severity === "warn" ? unsettled : blocking).push(finding);
      continue;
    }
    const severity =
      mode === "warn" ||
      (family !== undefined &&
        (unprovenFamilies ??= unproven(policy, records, ruleHashes)).has(family))
        ? "warn"
        : "block";
    (severity === "warn" ? unsettled : blocking).push(
      finding.severity === severity ? finding : { ...finding, severity },
    );
  }
  return {
    state: blocking.length ? "contradicted" : unsettled.length ? "unknown" : "satisfied",
    blocking,
    unsettled,
  };
}

/**
 * @cc [label:product] gate.settlement-release
 * Releasing a stop changes its state without clearing or regrading its findings.
 */
export function release(settlement: Settlement): Settlement {
  return { ...settlement, state: "released" };
}

function ruleNames(findings: Finding[]): string {
  const rules = new Set<string>();
  for (const { rule } of findings) rules.add(rule);
  return [...rules].join(", ");
}

/**
 * @cc [label:product] gate.settlement-status
 * Only a satisfied stop has a pass status. Unknown and released stops report the affected count and rule names.
 */
export function statusText(settlement: Settlement, options: StatusOptions): string {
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
}

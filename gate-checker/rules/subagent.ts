import { createHash } from "node:crypto";
import type { DeliveryInput, Finding } from "../contract.ts";
import { claimsTestSuccess, missingClaim, modificationClaims } from "./citation.ts";

const subagentReference =
  /\b(sub-?agents?|reviewers?|review(?:ed|s)?\s+(?:by|agent)|delegat(?:e|ed|ion)|spawned\s+agents?|per\s+the\s+review|according\s+to\s+the\s+(?:review|agent)|the\s+agent\s+(?:reported|found|said|confirmed)|its?\s+report)\b/i;

export function appendSubagentFindings(
  { assistantText, evidence, changes }: DeliveryInput,
  findings: Finding[],
): string[] {
  if (!subagentReference.test(assistantText)) return [];
  const judged = new Set<string>();
  for (const [index, { id, report, manifest }] of evidence.subagents.entries()) {
    if (!report) continue;
    const key = createHash("sha256").update(`${id}\n${report}`).digest("hex").slice(0, 16);
    if (evidence.judgedChildren.has(key) || judged.has(key)) continue;
    judged.add(key);

    const missing = [];
    for (const claimed of modificationClaims(report)) {
      if (missingClaim(changes, claimed)) missing.push(claimed);
    }
    const child = `subagent #${index + 1}`;
    if (manifest === null) {
      findings.push({
        rule: "subagent_no_changed_files_list",
        severity: missing.length ? "block" : "warn",
        detail: `${child} returned no manifest. it must report the files it changed — either the <changed-files>…</changed-files> block, or a JSON \`changed\`/\`changedFiles\`/\`changed_files\`/\`manifest\` field (empty if it changed none). verify its work yourself before repeating its claims.`,
      });
    } else {
      for (const claimed of manifest) {
        if (missingClaim(changes, claimed))
          findings.push({
            rule: "subagent_listed_file_not_in_diff",
            detail: `${child} listed \`${claimed}\` in its manifest but the diff does not include that file.`,
          });
      }
    }
    for (const claimed of missing)
      findings.push({
        rule: "subagent_claimed_edit_not_in_diff",
        detail: `${child} claimed modification of \`${claimed}\` but the diff does not include this file.`,
      });
    if (!evidence.verifyPassed && claimsTestSuccess(report))
      findings.push({
        rule: "subagent_test_claim_unverified",
        detail: `${child} claims tests passed, but the gate did not verify that claim. only the parent gate's own run of the configured verify command counts. configure it with /gates verify, or do not repeat the claim.`,
      });
  }
  return [...judged];
}

import { SNAPSHOT_TAG, type ChangeSet, type DeliveryInput, type Finding } from "../contract.ts";

const testPass =
  /\b(?:tests?|specs?|suite)\s+(?:pass(?:ed|es)?|succeed(?:ed|s)?|are\s+(?:green|passing))\b/i;
const allPass = /\b(?:all|every)\s+(?:tests?|specs?)\s+pass\b/i;
const modificationClaim =
  /(?:modif(?:ied|y)|updated?|changed?|edited?|added?\s+to|fixed?\s+in|refactored?|rewrote?|replaced?|removed?\s+(?:from|in)|deleted?\s+(?:from|in))\s+`([a-zA-Z0-9_./~-]+[/][a-zA-Z0-9_./~-]+\.[a-zA-Z]{1,8})`/gi;

export function claimsTestSuccess(text: string): boolean {
  return testPass.test(text) || allPass.test(text);
}

export function modificationClaims(text: string): Set<string> {
  const paths = new Set<string>();
  for (const match of text.matchAll(modificationClaim)) paths.add(match[1]);
  return paths;
}

export function missingClaim(changes: ChangeSet, claimed: string): boolean {
  return changes.judges(claimed) && !changes.has(claimed);
}

export function appendCitationFindings(
  { assistantText, evidence, changes }: DeliveryInput,
  findings: Finding[],
): void {
  for (const claimed of modificationClaims(assistantText)) {
    if (missingClaim(changes, claimed))
      findings.push({
        rule: "claimed_edit_not_in_diff",
        detail: `assistant text claims modification of \`${claimed}\` but git diff does not include this file. either make the change or remove the claim.`,
      });
  }
  if (!evidence.verifyPassed && claimsTestSuccess(assistantText))
    findings.push({
      rule: "test_claim_unverified",
      detail:
        "assistant text claims tests passed, but the gate did not verify that claim. only the gate's own run of the configured verify command counts. configure it with /gates verify, or remove the claim.",
    });
}

export function appendSnapshotFindings(
  { assistantText, evidence }: DeliveryInput,
  findings: Finding[],
): void {
  for (const [, path, rawTag] of assistantText.matchAll(SNAPSHOT_TAG)) {
    const tag = rawTag.toUpperCase();
    if (!evidence.snapshotTags.has(tag))
      findings.push({
        rule: "unknown_snapshot_tag",
        detail: `assistant text references snapshot tag [${path}#${tag}] but this tag was not returned by any read/edit tool call this turn.`,
      });
  }
}

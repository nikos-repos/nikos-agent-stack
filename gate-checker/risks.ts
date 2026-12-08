import type { AuditRisks, RiskFinding, RiskRule, ScopeFile } from "./contract.ts";

const pathRules: ReadonlyArray<
  readonly [id: RiskRule, category: string, pattern: RegExp, detail: string]
> = [
  [
    "risk.auth_permissions",
    "auth_permissions",
    /(^|\/)(auth|authorization|permissions?|roles?|policies)(\/|\.|-)/i,
    "authentication or permission behavior changed",
  ],
  [
    "risk.dependencies",
    "dependencies",
    /(^|\/)(package(-lock)?\.json|bun\.lock|pnpm-lock\.yaml|yarn\.lock|cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|poetry\.lock)$/i,
    "dependency manifest or lockfile changed",
  ],
  [
    "risk.migration",
    "migration",
    /(^|\/)(migrations?|schema)(\/|\.|-)/i,
    "database migration or schema changed",
  ],
  [
    "risk.public_contract",
    "public_contract",
    /(^|\/)(public|api|openapi|contracts?|proto|graphql)(\/|\.|-)/i,
    "public contract surface changed",
  ],
];
const destructive = /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from|rm\s+-rf)\b/i;
const testPath = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:^|\/)test_[^/]*$|\.(?:test|spec)\.[^/]*$/;
const markdownPath = /\.(?:md|markdown)$/i;
const assertion = /expect\(|assert|\.rejects|\.toThrow|\.toBe|\.toEqual|should\./;

/**
 * Findings are advisory and do not establish that a change is incorrect. One finding per id, path and line,
 * sorted by id, then path, then line; every binary file shares one finding on the first binary path.
 */
export const auditRisks: AuditRisks = (scope) => {
  const findings: RiskFinding[] = [];
  const seen = new Set<string>();
  const add = (
    id: RiskRule,
    category: string,
    file: ScopeFile,
    detail: string,
    line: number | null = null,
  ): void => {
    const key = `${id}:${file.path}:${line ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      id,
      category,
      severity: "advisory",
      evidence: { path: file.path, line, change_type: file.type, detail },
    });
  };
  const hasNonTestChange = scope.files.some(
    ({ path }) => !testPath.test(path) && !markdownPath.test(path),
  );
  let binaryCount = 0;
  let firstBinary: ScopeFile | null = null;
  for (const file of scope.files) {
    for (const [id, category, pattern, detail] of pathRules)
      if (pattern.test(file.path)) add(id, category, file, detail);
    if (file.type === "deleted")
      add("risk.file_deletion", "deletion", file, "tracked file deleted");
    if (file.type === "renamed")
      add("risk.rename", "rename", file, `file renamed from ${file.old_path ?? "unknown"}`);
    if (
      file.old_mode &&
      file.new_mode &&
      file.old_mode !== "000000" &&
      file.new_mode !== "000000" &&
      file.old_mode !== file.new_mode
    )
      add(
        "risk.mode_change",
        "mode",
        file,
        `file mode changed from ${file.old_mode} to ${file.new_mode}`,
      );
    if (file.binary) {
      binaryCount++;
      if (!firstBinary || file.path.localeCompare(firstBinary.path) < 0) firstBinary = file;
    }
    if (file.submodule) add("risk.submodule", "submodule", file, "submodule pointer changed");
    if (file.type === "nested_repo")
      add("risk.nested_repo", "nested_repo", file, "untracked nested git repository");
    const checkOracle = hasNonTestChange && file.type === "modified" && testPath.test(file.path);
    let oracleFound = false;
    for (const line of Object.hasOwn(scope.added, file.path) ? scope.added[file.path] : []) {
      if (destructive.test(line.text))
        add(
          "risk.destructive_operation",
          "destructive_operation",
          file,
          "destructive operation added",
          line.line,
        );
      if (checkOracle && !oracleFound && assertion.test(line.text)) {
        add(
          "risk.oracle_changed",
          "oracle",
          file,
          "an existing test's expectations changed in the same request as the code it tests; confirm the old expectation was wrong",
          line.line,
        );
        oracleFound = true;
      }
    }
  }
  if (firstBinary)
    add(
      "risk.binary",
      "binary",
      firstBinary,
      binaryCount === 1
        ? "binary content changed"
        : `binary content changed in ${binaryCount} files`,
    );
  return findings.sort(
    (left, right) =>
      left.id.localeCompare(right.id) ||
      left.evidence.path.localeCompare(right.evidence.path) ||
      (left.evidence.line ?? 0) - (right.evidence.line ?? 0),
  );
};

const path_rules = [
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
const test_path =
  /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:^|\/)test_[^/]*$|\.(?:test|spec)\.[^/]*$/;
const markdown_path = /\.(?:md|markdown)$/i;
const assertion = /expect\(|assert|\.rejects|\.toThrow|\.toBe|\.toEqual|should\./;

function evidence(file, detail, line = null) {
  return { path: file.path, line, change_type: file.type, detail };
}
/** Findings are advisory and do not establish that a change is incorrect. */
export function auditscope(scope) {
  const findings = [];
  const seen = new Set();
  const add = (id, category, file, detail, line = null) => {
    const key = `${id}:${file.path}:${line ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ id, category, severity: "advisory", evidence: evidence(file, detail, line) });
  };
  const files = scope?.files ?? [];
  const has_non_test_change = files.some(
    ({ path }) => !test_path.test(path) && !markdown_path.test(path),
  );
  let binary_count = 0;
  let first_binary = null;
  for (const file of files) {
    for (const [id, category, pattern, detail] of path_rules)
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
      binary_count++;
      if (!first_binary || file.path.localeCompare(first_binary.path) < 0) first_binary = file;
    }
    if (file.submodule) add("risk.submodule", "submodule", file, "submodule pointer changed");
    if (file.type === "nested_repo")
      add("risk.nested_repo", "nested_repo", file, "untracked nested git repository");
    const check_oracle =
      has_non_test_change && file.type === "modified" && test_path.test(file.path);
    let oracle_found = false;
    for (const line of (scope?.added && Object.hasOwn(scope.added, file.path)
      ? scope.added[file.path]
      : []) ?? []) {
      if (destructive.test(line.text))
        add(
          "risk.destructive_operation",
          "destructive_operation",
          file,
          "destructive operation added",
          line.line,
        );
      if (check_oracle && !oracle_found && assertion.test(line.text)) {
        add(
          "risk.oracle_changed",
          "oracle",
          file,
          "an existing test's expectations changed in the same request as the code it tests; confirm the old expectation was wrong",
          line.line,
        );
        oracle_found = true;
      }
    }
  }
  if (first_binary)
    add(
      "risk.binary",
      "binary",
      first_binary,
      binary_count === 1
        ? "binary content changed"
        : `binary content changed in ${binary_count} files`,
    );
  findings.sort(
    (left, right) =>
      left.id.localeCompare(right.id) ||
      left.evidence.path.localeCompare(right.evidence.path) ||
      (left.evidence.line ?? 0) - (right.evidence.line ?? 0),
  );
  return {
    scope_digest: String(scope?.digest ?? ""),
    outcome: findings.length ? "advisory_findings" : "clean",
    findings,
  };
}

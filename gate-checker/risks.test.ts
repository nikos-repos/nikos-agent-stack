import { expect, test } from "bun:test";
import type { AuditScope, RiskFinding, RiskRule, ScopeFile } from "./contract.ts";
import { auditScope } from "./fixtures.ts";
import { auditRisks } from "./risks.ts";

const file = (path: string, type: string, fields: Partial<ScopeFile> = {}): ScopeFile => ({
  path,
  type,
  staged: false,
  unstaged: true,
  old_path: null,
  old_mode: null,
  new_mode: null,
  binary: false,
  submodule: false,
  ...fields,
});
const scopeOf = (files: ScopeFile[], added: AuditScope["added"] = {}): AuditScope => ({
  ...auditScope,
  files,
  added,
});

test("reports advisory risk ids with paths and added-line evidence, sorted by id, path and line", () => {
  const findings = auditRisks(
    scopeOf(
      [
        file("package.json", "modified"),
        file("vendor/lib", "modified", { submodule: true }),
        file("src/auth/login.ts", "modified"),
        file("db/migrations/001.sql", "added"),
        file("api/schema.json", "modified"),
        file("old.ts", "deleted"),
        file("current.ts", "renamed", { old_path: "original.ts" }),
        file("vendor/example", "nested_repo"),
        file("tool.sh", "modified", { old_mode: "100644", new_mode: "100755" }),
      ],
      { "db/migrations/001.sql": [{ line: 7, text: "DROP TABLE sample;" }] },
    ),
  );
  expect(
    findings.map(({ id, severity, evidence }) => [id, severity, evidence.path, evidence.line]),
  ).toEqual([
    ["risk.auth_permissions", "advisory", "src/auth/login.ts", null],
    ["risk.dependencies", "advisory", "package.json", null],
    ["risk.destructive_operation", "advisory", "db/migrations/001.sql", 7],
    ["risk.file_deletion", "advisory", "old.ts", null],
    ["risk.migration", "advisory", "api/schema.json", null],
    ["risk.migration", "advisory", "db/migrations/001.sql", null],
    ["risk.mode_change", "advisory", "tool.sh", null],
    ["risk.nested_repo", "advisory", "vendor/example", null],
    ["risk.public_contract", "advisory", "api/schema.json", null],
    ["risk.rename", "advisory", "current.ts", null],
    ["risk.submodule", "advisory", "vendor/lib", null],
  ]);
});

test("summarizes multiple binary changes in a single advisory finding", () => {
  const findings = auditRisks(
    scopeOf([
      file("z.bin", "added", { binary: true }),
      file("a.bin", "modified", { binary: true }),
    ]),
  );
  expect(findings).toEqual([
    {
      id: "risk.binary",
      category: "binary",
      severity: "advisory",
      evidence: {
        path: "a.bin",
        line: null,
        change_type: "modified",
        detail: "binary content changed in 2 files",
      },
    },
  ]);
});

test("flags the first changed assertion in an existing test only when production code also changed", () => {
  const files = [
    file("tool.test.ts", "modified"),
    file("other.test.ts", "added"),
    file("README.md", "modified"),
  ];
  const added = {
    "tool.test.ts": [
      { line: 3, text: "const value = getValue();" },
      { line: 4, text: "expect(value).toBe(1);" },
      { line: 5, text: "expect(value).toBeDefined();" },
    ],
    "other.test.ts": [{ line: 2, text: "expect(value).toBe(2);" }],
  };
  expect(auditRisks(scopeOf(files, added))).toEqual([]);
  expect(auditRisks(scopeOf([...files, file("tool.ts", "modified")], added))).toMatchObject([
    { id: "risk.oracle_changed", evidence: { path: "tool.test.ts", line: 4 } },
  ]);
});

test("an audited scope yields each advisory with its category, change type and detail", () => {
  const advisory = (
    id: RiskRule,
    category: string,
    path: string,
    change_type: string,
    detail: string,
    line: number | null = null,
  ): RiskFinding => ({
    id,
    category,
    severity: "advisory",
    evidence: { path, line, change_type, detail },
  });
  expect(auditRisks(auditScope)).toEqual([
    advisory("risk.binary", "binary", "assets/logo.png", "modified", "binary content changed"),
    advisory(
      "risk.dependencies",
      "dependencies",
      "package.json",
      "modified",
      "dependency manifest or lockfile changed",
    ),
    advisory("risk.file_deletion", "deletion", "src/old.ts", "deleted", "tracked file deleted"),
    advisory(
      "risk.migration",
      "migration",
      "migrations/002_users.sql",
      "added",
      "database migration or schema changed",
    ),
    advisory(
      "risk.mode_change",
      "mode",
      "bin/run",
      "modified",
      "file mode changed from 100644 to 100755",
    ),
    advisory(
      "risk.oracle_changed",
      "oracle",
      "src/parser.test.ts",
      "modified",
      "an existing test's expectations changed in the same request as the code it tests; confirm the old expectation was wrong",
      1,
    ),
    advisory("risk.rename", "rename", "src/lexer.ts", "renamed", "file renamed from src/tokens.ts"),
  ]);
});

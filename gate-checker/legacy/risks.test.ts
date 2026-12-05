import { expect, test } from "bun:test";
import { auditscope } from "./risks.js";

test("reports advisory risk ids with the audited scope, paths, and added line evidence", () => {
  const result = auditscope({
    digest: "scope-1",
    files: [
      { path: "package.json", type: "modified" },
      { path: "vendor/lib", type: "modified", submodule: true },
      { path: "src/auth/login.ts", type: "modified" },
      { path: "db/migrations/001.sql", type: "added" },
      { path: "api/schema.json", type: "modified" },
      { path: "old.ts", type: "deleted" },
      { path: "current.ts", type: "renamed", old_path: "original.ts" },
      { path: "vendor/example", type: "nested_repo" },
      { path: "tool.sh", type: "modified", old_mode: "100644", new_mode: "100755" },
    ],
    added: { "db/migrations/001.sql": [{ line: 7, text: "DROP TABLE sample;" }] },
  });
  expect(result.scope_digest).toBe("scope-1");
  expect(result.outcome).toBe("advisory_findings");
  expect(
    result.findings.map(({ id, severity, evidence }) => [
      id,
      severity,
      evidence.path,
      evidence.line,
    ]),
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
  const { findings } = auditscope({
    files: [
      { path: "z.bin", type: "added", binary: true },
      { path: "a.bin", type: "modified", binary: true },
    ],
  });
  expect(findings).toMatchObject([
    { id: "risk.binary", evidence: { path: "a.bin", detail: expect.stringContaining("2 files") } },
  ]);
});

test("flags the first changed assertion in an existing test only when production code also changed", () => {
  const files = [
    { path: "tool.test.ts", type: "modified" },
    { path: "other.test.ts", type: "added" },
    { path: "README.md", type: "modified" },
  ];
  const added = {
    "tool.test.ts": [
      { line: 3, text: "const value = getValue();" },
      { line: 4, text: "expect(value).toBe(1);" },
      { line: 5, text: "expect(value).toBeDefined();" },
    ],
    "other.test.ts": [{ line: 2, text: "expect(value).toBe(2);" }],
  };
  expect(auditscope({ files, added })).toMatchObject({ outcome: "clean", findings: [] });
  expect(
    auditscope({ files: [...files, { path: "tool.ts", type: "modified" }], added }).findings,
  ).toMatchObject([{ id: "risk.oracle_changed", evidence: { path: "tool.test.ts", line: 4 } }]);
});

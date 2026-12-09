import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { commands } from "./commands.ts";
import { findings } from "./fixtures.ts";

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: workspace, env: process.env, stdio: "ignore" });

test("parses one program with plain arguments and rejects an empty command", () => {
  expect(commands.parse("  true --flag ")).toEqual({ argv: ["true", "--flag"] });
  expect(commands.parse(" \t ")).toEqual({
    refusal:
      "gate commands run without a shell as one program with plain arguments; name a program, script, or package script.",
  });
});

test.each([
  ["bun test && true", '"&&" needs a shell'],
  ["cd ../other", '"cd" needs a shell'],
  ["tools/cd ../other", '"tools/cd" needs a shell'],
  ['touch "started"', "needs a shell"],
  ["touch started\ntrue", "a line break needs a shell"],
])("refuses shell syntax in %p", (command, reason) => {
  expect(commands.parse(command)).toEqual({ refusal: expect.stringContaining(reason) });
});

// a failed run blocks (no severity) and names how it ended; a refused or unstartable command is the user's to fix,
// so it warns.
test.each([
  [
    "touch ../started missing/file",
    true,
    undefined,
    "exit",
    "exited non-zero. the change is not verified.",
  ],
  ["false", false, undefined, "exit", "\n   no output; command exited with 1."],
  ["touch ../started || true", false, "warn", null, '"||" needs a shell'],
  ["cd .. && touch started", false, "warn", null, '"cd" needs a shell'],
  ["missing-verify-program ../started", false, "warn", null, "could not start"],
] as const)(
  "verify fails for %p (started: %p)",
  async (command, started, severity, kind, detail) => {
    const root = join(workspace, "repo");
    mkdirSync(root);
    expect(await commands.verify(root, command)).toEqual({
      failure: { rule: "verify_command_failed", severity, detail: expect.stringContaining(detail) },
      kind,
      tail: expect.any(String),
    });
    expect(existsSync(join(workspace, "started"))).toBe(started);
  },
);

test("verify passes in the supplied repository root and keeps only what the passing run printed", async () => {
  const root = join(workspace, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.txt"), "two\n");
  const passed = { failure: null, kind: null };
  expect(await commands.verify(root, "ls src/a.txt")).toEqual({ ...passed, tail: "src/a.txt" });
  expect(await commands.verify(root, "true")).toEqual({ ...passed, tail: "" });
});

test("verify keeps a 64 KiB tail per stream without failing a noisy success", async () => {
  writeFileSync(
    join(workspace, "noisy.js"),
    `process.stdout.write("X".repeat(100_000) + "a".repeat(65_536));
     process.stderr.write("Y".repeat(100_000) + "b".repeat(65_536));
     process.exitCode = Number(process.argv[2]);`,
  );
  expect((await commands.verify(workspace, "bun noisy.js 0")).failure).toBeNull();
  expect((await commands.verify(workspace, "bun noisy.js 1")).failure).toEqual({
    rule: "verify_command_failed",
    detail: expect.stringMatching(/\n   a{65536}b{65536}$/),
  });
});

test("complexity does not run for an empty changed set", async () => {
  expect(await commands.complexity(workspace, "touch started", new Set())).toBeNull();
  expect(existsSync(join(workspace, "started"))).toBe(false);
});

test("complexity refuses shell syntax without running the linter", async () => {
  expect(await commands.complexity(workspace, "touch started; true", new Set(["file.ts"]))).toEqual(
    {
      rule: "complexity_check_failed",
      severity: "warn",
      detail: expect.stringContaining('"started;" needs a shell'),
    },
  );
  expect(existsSync(join(workspace, "started"))).toBe(false);
});

test("complexity passes sorted literal paths and renders JSON diagnostics", async () => {
  writeFileSync(
    join(workspace, "lint.js"),
    `console.log(JSON.stringify(process.argv.slice(2).map((filePath) => ({
       filePath, messages: [{ line: 1, message: "complexity of 31 exceeds 20" }],
     }))));`,
  );
  const changed = new Set(["src/z *.ts", "src/parser.ts"]);
  expect(await commands.complexity(workspace, "bun lint.js", changed)).toEqual({
    rule: "complexity_check_failed",
    severity: "warn",
    detail:
      "complexity linter reported findings for changed files:\n   src/parser.ts:1: complexity 31; complexity of 31 exceeds 20\n   src/z *.ts:1: complexity 31; complexity of 31 exceeds 20",
  });
});

test("complexity ignores stderr when successful JSON has no diagnostics", async () => {
  writeFileSync(join(workspace, "lint.js"), `console.log("[]"); console.error("linter note");`);
  expect(await commands.complexity(workspace, "bun lint.js", new Set(["file.ts"]))).toBeNull();
});

test("complexity warns when a failed linter emits plain-text diagnostics", async () => {
  const fixture = findings.find((finding) => finding.rule === "complexity_check_failed")!;
  writeFileSync(
    join(workspace, "lint.js"),
    `console.error(${JSON.stringify(fixture.detail)}); process.exitCode = 1;`,
  );
  expect(await commands.complexity(workspace, "bun lint.js", new Set(["src/parser.ts"]))).toEqual({
    ...fixture,
    detail:
      "complexity linter could not complete for changed files:\n   src/parser.ts:1 complexity 31",
  });
});

describe("commit state", () => {
  beforeEach(() => {
    git("init", "-q");
    mkdirSync(join(workspace, "src"));
    writeFileSync(join(workspace, "src", "parser.ts"), "one\n");
    git("add", "src/parser.ts");
    git(
      "-c",
      "user.name=Gate Test",
      "-c",
      "user.email=gate-test@example.invalid",
      "commit",
      "-qm",
      "initial",
    );
    writeFileSync(join(workspace, "untracked.ts"), "untracked\n");
  });

  test("ignores untracked files", () => {
    expect(commands.commitState(workspace)).toBeNull();
  });

  describe("with staged and unstaged changes", () => {
    beforeEach(() => {
      writeFileSync(join(workspace, "src", "parser.ts"), "two\n");
      writeFileSync(join(workspace, "src", "lexer.ts"), "new\n");
      git("add", "src/lexer.ts");
    });

    test("reports staged and unstaged changes", () => {
      expect(commands.commitState(workspace)).toEqual({
        rule: "uncommitted_changes",
        detail:
          "the working tree still carries uncommitted changes to tracked files. commit this unit of work before yielding (one logical change = one commit).\n   A  src/lexer.ts\n    M src/parser.ts",
      });
    });
  });
});

test("commit state is unreadable outside a Git work tree", () => {
  expect(commands.commitState(workspace)).toEqual({
    rule: "repo_state_unreadable",
    detail:
      "the working tree's commit state could not be read: Error: Command failed: git status --porcelain --untracked-files=no\nfatal: not a git repository (or any of the parent directories): .git\n",
  });
});

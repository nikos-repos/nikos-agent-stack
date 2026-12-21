import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { type CommandResult, runCli, runCommand } from "./ncm.ts";

beforeEach(() => {
  execFileSync("git", ["init", "--quiet"], { cwd: workspace, env: process.env });
});

async function cli(...args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const status = await runCli(
    args,
    (line) => stdout.push(line),
    (line) => stderr.push(line),
  );
  return { status, stdout, stderr };
}

test("check reports malformed directives, invalid labels, missing prose and incomplete ceilings", async () => {
  const file = join(workspace, "broken.ts");
  writeFileSync(
    file,
    [
      "// @cc[label:product] joined",
      "// @cc [label:product, owner:team] spaced",
      "// @cc [label:toString] unknown-label",
      "// Prose.",
      "// @cc no-label",
      "// Prose.",
      "// @cc [label:product,label:security] two-labels",
      "// Prose.",
      "// @cc [label:security] no-body",
      "// @cc [label:ceiling] no-ending",
      "// A shortcut.",
      "// @cc [label:ceiling] empty-ending",
      "// A shortcut.",
      "// until:",
      "// @cc [label:ceiling] early-ending",
      "// until: an index exists.",
      "// More prose.",
      "// @cc [label:ceiling] only-ending",
      "// until: an index exists.",
    ].join("\n"),
  );
  expect(await cli("check", file)).toEqual({
    status: 1,
    stderr: [],
    stdout: [
      "broken.ts:1: invalid @cc directive",
      "broken.ts:2: invalid @cc directive",
      "broken.ts:3: contract unknown-label: label must be product, security, architecture, or ceiling",
      "broken.ts:5: contract no-label: label must be product, security, architecture, or ceiling",
      "broken.ts:7: contract two-labels: label must be product, security, architecture, or ceiling",
      "broken.ts:9: contract no-body: no prose body",
      "broken.ts:10: ceiling no-ending: needs a until: trailer as its last line",
      "broken.ts:12: ceiling empty-ending: needs a until: trailer as its last line",
      "broken.ts:15: ceiling early-ending: needs a until: trailer as its last line",
      "broken.ts:18: contract only-ending: no prose body",
      "ncm: broken.ts: 10 findings in 1 files",
    ],
  });
});

test("scoped check reports duplicate ids on the requested side and sorts findings by file and line", async () => {
  const scope = join(workspace, "a");
  mkdirSync(scope);
  mkdirSync(join(workspace, "sub"));
  writeFileSync(
    join(scope, "CONTRACTS"),
    "@cc [label:security] shared\nLocal rule.\n@cc [label:product] local\nFirst rule.\n@cc [label:product] local\nSecond rule.\n",
  );
  writeFileSync(join(scope, "z.ts"), "// @cc[label:product] joined\n");
  writeFileSync(
    join(workspace, "sub", "CONTRACTS"),
    "@cc [label:architecture] shared\nOther directory rule.\n",
  );
  expect(await cli("check", scope)).toEqual({
    status: 1,
    stderr: [],
    stdout: [
      "a/CONTRACTS:1: duplicate id shared across CONTRACTS files (also at sub/CONTRACTS:1)",
      "a/CONTRACTS:5: duplicate id local (first at line 3)",
      "a/z.ts:1: invalid @cc directive",
      "ncm: a: 3 findings in 2 files",
    ],
  });
});

describe("standalone check with no explicit path", () => {
  let result: Bun.SyncSubprocess<"pipe", "pipe">;
  beforeEach(() => {
    writeFileSync(join(workspace, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(workspace, "ignored.ts"), "// @cc[label:security] invalid\n");
    writeFileSync(join(workspace, "README.md"), "<!-- @cc[label:product] invalid-example -->\n");
    writeFileSync(
      join(workspace, "page.html"),
      "<!-- @cc [label:ceiling,owner:web] text-only\nRender plain text.\nuntil: previews are supported. -->\n",
    );
    writeFileSync(
      join(workspace, "sort.ts"),
      "/*//////\n * @cc [label:product] banner\n * Kept.\n */\n/**\n * @cc [label:ceiling] all-pairs\n * Compares every pair.\n * until: lists grow.\n * @returns the pairs\n */\n",
    );
    writeFileSync(
      join(workspace, "view.tsx"),
      "  {/**/}\n  {/* @cc [label:product] rows\n  Sorted. */}\n",
    );
    writeFileSync(join(workspace, "lib.rs"), "//! @cc [label:security] input\n//! Untrusted.\n");
    writeFileSync(
      join(workspace, "limits.ts"),
      "// @cc [label:ceiling] limit\n// One page.\n// until: paging exists.\n{/* default */ limit: 1},\n// @cc [label:ceiling] size\n// Small.\n// until: rows grow.\n{/* default size\n   for everyone */ size: 2},\n",
    );
    result = Bun.spawnSync([process.execPath, join(import.meta.dir, "ncm.ts"), "check"], {
      cwd: workspace,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
  });

  test("check defaults to the current directory and prints clean totals without ignored files or Markdown examples", () => {
    expect({
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }).toEqual({
      exitCode: 0,
      stdout: "ncm: clean. 7 contracts in 5 files (4 ceilings)\n",
      stderr: "",
    });
  });
});

test("check still visits later targets and exits 2 when a path cannot be scanned", async () => {
  const missing = join(workspace, "absent.ts");
  const broken = join(workspace, "broken.ts");
  writeFileSync(broken, "// @cc[label:product] joined\n");
  expect(await cli("check", missing, broken)).toEqual({
    status: 2,
    stderr: [`ncm: could not scan ${missing}: no such path: ${missing}`],
    stdout: ["broken.ts:1: invalid @cc directive", "ncm: broken.ts: 1 findings in 1 files"],
  });
});

test("list prints inherited and local contracts once in location order", async () => {
  const src = join(workspace, "src");
  mkdirSync(src);
  writeFileSync(
    join(workspace, "CONTRACTS"),
    "@cc [label:architecture] repo-rule\nFirst line.\n\nSecond paragraph.\n",
  );
  writeFileSync(join(src, "CONTRACTS"), "@cc [label:security] source-rule\nValidate input.\n");
  writeFileSync(
    join(src, "app.ts"),
    "/**\n * @cc [label:product] entry\n * Returns a result.\n */\n",
  );
  writeFileSync(join(src, "other.ts"), "// @cc [label:product] unrelated\n// Other behavior.\n");
  writeFileSync(
    join(src, "example.md"),
    "<!-- @cc [label:product] example\nNot a declaration. -->\n",
  );
  const governing = [
    "CONTRACTS:1\tarchitecture\trepo-rule\tFirst line. Second paragraph.",
    "src/CONTRACTS:1\tsecurity\tsource-rule\tValidate input.",
    "src/app.ts:2\tproduct\tentry\tReturns a result.",
  ];
  expect(await cli("list", join(src, "app.ts"))).toEqual({
    status: 0,
    stderr: [],
    stdout: [...governing, "ncm: 3 contracts apply to 1 paths"],
  });
  expect(
    await cli("list", join(src, "app.ts"), src, join(src, "CONTRACTS"), join(src, "example.md")),
  ).toEqual({
    status: 0,
    stderr: [],
    stdout: [...governing, "ncm: 3 contracts apply to 4 paths"],
  });
});

describe("list usage", () => {
  let other: string;
  beforeEach(() => {
    other = join(workspace, "other");
    mkdirSync(other);
    execFileSync("git", ["init", "--quiet"], { cwd: other, env: process.env });
  });
  test("list exits 2 without a path or with targets from different repositories", async () => {
    expect(await cli("list")).toEqual({
      status: 2,
      stdout: [],
      stderr: [expect.stringContaining("list <path>...")],
    });
    expect(await cli("list", workspace, other)).toEqual({
      status: 2,
      stdout: [],
      stderr: [
        `ncm: list paths must share one repository; ${other} is outside ${realpathSync(workspace)}`,
      ],
    });
  });

  test("a list bound to one repository refuses a nested repository's path before reading any of its files", async () => {
    // both files the listing would read fail when read: CONTRACTS is a directory, x.ts a socket.
    mkdirSync(join(other, "CONTRACTS"));
    const file = join(other, "x.ts");
    const socket = createServer();
    const listening = Promise.withResolvers<void>();
    socket.listen(file, listening.resolve);
    await listening.promise;
    try {
      const read = (path: string) =>
        readFile(path).then(
          () => "read",
          () => "failed",
        );
      expect([await read(join(other, "CONTRACTS")), await read(file)]).toEqual([
        "failed",
        "failed",
      ]);
      const root = realpathSync(workspace);
      const results: CommandResult[] = [];
      await runCommand("list", [file], (result) => results.push(result), undefined, root);
      expect(results).toEqual([
        {
          kind: "error",
          scope: undefined,
          reason: `list paths must share one repository; ${file} is outside ${root}`,
          outsideGit: false,
        },
      ]);
    } finally {
      socket.close();
    }
  });
});

test("ledger prints only ceilings, including a missing ending, without failing the command", async () => {
  writeFileSync(
    join(workspace, "limits.py"),
    "# @cc [label:ceiling] local-cache\n# Cache in this process.\n# until: there are multiple workers.\n",
  );
  writeFileSync(
    join(workspace, "CONTRACTS"),
    "@cc [label:security] input\nValidate input.\n@cc [label:ceiling] single-format\nAccept one format.\n",
  );
  expect(await cli("ledger", workspace)).toEqual({
    status: 0,
    stderr: [],
    stdout: [
      "CONTRACTS:3\tsingle-format\tuntil: (missing)",
      "limits.py:1\tlocal-cache\tuntil: there are multiple workers.",
      "ncm: .: 2 ceilings in 2 files",
    ],
  });
});

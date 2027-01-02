#!/usr/bin/env bun
/**
 * The verify ladder of docs/testing.md, cheapest rung first. It stops at the first failure.
 *
 *   bun run verify           check, the test files that own the changed modules, the REVIEW.md rows the diff triggers
 *   bun run verify --full    the same, then the whole suite; run it on the final tree before committing
 *   bun run verify --rows    list REVIEW.md rows whose triggers no commit has touched in 90 days
 *
 * @cc [label:product] verify-ladder
 * Exit 0 means every rung that ran passed, and the last line printed is the `Verified:` line for the commit body.
 * "Changed" is the working tree against HEAD, untracked files included, a rename counted at both paths. A changed
 * source file with no owning test file in docs/test-map.md, listed there or not, is named, never failed. Under
 * --full, a repo with no test files prints "no application tests" and says so in the `Verified:` line; an empty
 * suite is never reported as a pass. REVIEW.md rows are read from HEAD (none when HEAD has no REVIEW.md), so a
 * diff cannot drop the row that reviews it; triggered rows are printed for the reviewer and never fail the run.
 *
 * @cc [label:ceiling] whole-repo-check
 * The first rung runs `bun run check` on the whole repo, not on the changed files: tsc checks a project, and
 * landmines.mjs reads an allow entry for a file outside its arguments as fallen to zero.
 * until: the check takes more than a few seconds, or landmines.mjs can check a subset of files.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

const flags = new Set(process.argv.slice(2));
const source = /\.([cm]?[jt]s|[jt]sx)$/;
const testFile = /[._](test|spec)\.([cm]?[jt]s|[jt]sx)$/; // the files `bun test` collects, probed on Bun 1.3.14

function git(argv: string[], optional = false): string {
  const run = Bun.spawnSync(["git", ...argv]);
  if (run.success) return run.stdout.toString();
  if (optional) return "";
  throw new Error(`git ${argv.join(" ")} failed: ${run.stderr.toString().trim()}`);
}

function paths(argv: string[]): string[] {
  return git([...argv, "-z"])
    .split("\0")
    .filter(Boolean);
}

/** The body rows of the one markdown table in `text`, cells trimmed and stripped of backticks. */
function rows(text: string): string[][] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll("`", "")),
    );
}

function rung(name: string, command: string[]): void {
  console.log(`verify: ${name}: ${command.join(" ")}`);
  const { exitCode } = Bun.spawnSync(command, { stdio: ["inherit", "inherit", "inherit"] });
  if (exitCode === 0) return;
  console.error(`verify: ${name} failed (exit ${exitCode})`);
  process.exit(exitCode || 1);
}

const review = rows(git(["show", "HEAD:REVIEW.md"], true)).map(([triggers = "", check = ""]) => ({
  globs: triggers.split(/\s+/),
  check,
}));

if (flags.has("--rows")) {
  for (const { globs, check } of review) {
    const touched = git([
      "log",
      "-1",
      "--since=90.days",
      "--format=%h",
      "--",
      ...globs.map((glob) => `:(glob)${glob}`),
    ]);
    if (!touched.trim()) console.log(`stale: ${globs.join(" ")}: ${check}`);
  }
  process.exit(0);
}

// Bun can satisfy a missing dependency from an ancestor, even with --no-install.
const localModules = join(import.meta.dir, "node_modules") + sep;
for (const specifier of [
  "@oh-my-pi/pi-utils/prompt",
  "@oh-my-pi/pi-utils/dirs",
  "@oh-my-pi/omptype/zod",
  "@oh-my-pi/pi-ai",
  "@oh-my-pi/pi-coding-agent",
]) {
  try {
    const resolved = realpathSync(Bun.resolveSync(specifier, import.meta.dir));
    if (resolved.startsWith(localModules)) continue;
    console.error(`verify: ${specifier} resolved outside this checkout: ${resolved}`);
  } catch (error) {
    console.error(`verify: cannot resolve ${specifier}: ${String(error)}`);
  }
  console.error("Run `bun install --frozen-lockfile` in this checkout before verifying.");
  process.exit(1);
}

const changed = [
  ...new Set([
    ...paths(["diff", "--name-only", "--no-renames", "HEAD"]),
    ...paths(["ls-files", "--others", "--exclude-standard"]),
  ]),
];

rung("check", ["bun", "run", "check"]);

const owner = new Map(
  rows(await Bun.file("docs/test-map.md").text()).map(([module = "", test = ""]) => [module, test]),
);
const owners = new Set<string>();
const unowned: string[] = [];
for (const file of changed) {
  // A file with no row counts when it exists: a test file runs itself, any other source file has no owner.
  let test = owner.get(file);
  if (test === undefined && existsSync(file))
    test = testFile.test(file) ? file : source.test(file) ? "untested" : undefined;
  if (test === "untested") unowned.push(file);
  else if (test) owners.add(test);
}
if (unowned.length) console.log(`verify: no owning test file: ${unowned.join(", ")}`);
if (owners.size) rung("owning tests", ["bun", "test", ...[...owners].map((file) => `./${file}`)]);

for (const { globs, check } of review) {
  const matchers = globs.map((glob) => new Bun.Glob(glob));
  if (changed.some((file) => matchers.some((glob) => glob.match(file))))
    console.log(`review: ${globs.join(" ")}: ${check}`);
}

let suite = "";
if (flags.has("--full")) {
  if (
    paths(["ls-files", "--cached", "--others", "--exclude-standard"]).some(
      (file) => testFile.test(file) && existsSync(file),
    )
  ) {
    rung("full suite", ["bun", "test"]);
    suite = "; full suite ok";
  } else {
    console.log("verify: no application tests");
    suite = "; no application tests";
  }
}
console.log(
  `Verified: bun run verify${flags.has("--full") ? " --full" : ""} (check ok; owning tests: ${owners.size ? `${owners.size} file(s) ok` : "none"}${suite})`,
);

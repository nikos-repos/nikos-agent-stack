import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scan, type finding } from "../ncm.ts";
import { readTurnBaseline, resolveGitRoot } from "./turn-start.ts";

// @cc [label:product] stop-gate
// checks tracked files against the session's turn-start commit (an empty tree before the first commit),
// plus untracked-unignored files. if the baseline is absent, checks the files `git status` lists instead.
// exits 2 with findings or a repository discovery failure so Claude keeps working;
// exits 0 when clean, outside a Git work tree, or continuing from a stop hook.
// each changed file is checked on its own, so a collision an edited CONTRACTS file causes
// is reported on that file. A disappearing file is skipped without dropping later files;
// a failed git listing and other file inspection or scan failures block the stop rather than passing unchecked files.
// unreadable or non-JSON input exits 1, a non-blocking hook error: without stop_hook_active a block could repeat forever.
let input: { cwd?: string; session_id?: string; stop_hook_active?: boolean };
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch (cause) {
  console.error(
    `ncm stop hook could not read its input: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  process.exit(1);
}
if (input?.stop_hook_active === true) process.exit(0);

const cwd = input?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
let root: string | null;
try {
  root = resolveGitRoot(cwd);
} catch (cause) {
  console.error(
    `ncm could not find the repository: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  process.exit(2);
}
if (root === null) process.exit(0);

const changed = new Set<string>();
try {
  const options = { cwd: root, encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024 };
  const baseline =
    input?.session_id === undefined ? undefined : readTurnBaseline(root, input.session_id);
  if (baseline === undefined) {
    const status = execFileSync(
      "git",
      [
        "--no-optional-locks",
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--no-renames",
      ],
      options,
    );
    for (const entry of status.split("\0")) {
      if (entry) changed.add(entry.slice(3));
    }
  } else {
    const tree =
      baseline === null
        ? execFileSync("git", ["hash-object", "-t", "tree", "--stdin"], {
            ...options,
            input: "",
          }).trim()
        : `${baseline}^{commit}`;
    for (const args of [
      ["--no-optional-locks", "diff", "--name-only", "-z", "--no-renames", tree, "--"],
      ["ls-files", "-z", "--others", "--exclude-standard"],
    ]) {
      for (const file of execFileSync("git", args, options).split("\0")) {
        if (file) changed.add(file);
      }
    }
  }
} catch (cause) {
  console.error(
    `ncm could not list changed files: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  process.exit(2);
}
if (!changed.size) process.exit(0);

const findings: finding[] = [];
for (const file of changed) {
  const path = resolve(root, file);
  try {
    // a nested repository lists as a directory: it is another project.
    if (statSync(path).isFile()) findings.push(...(await scan(path)).findings);
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException;
    if (error?.code === "ENOENT" && error.path === path) continue;
    findings.push({
      file,
      line: 1,
      message: `could not check file: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}
if (!findings.length) process.exit(0);

console.error("ncm found contract problems in changed files:");
for (const { file, line, message } of findings) console.error(`${file}:${line}: ${message}`);
console.error("fix the code or the contract, then finish.");
process.exit(2);

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scan, type finding } from "../ncm.ts";

// @cc [label:product] stop-gate
// exits 2 with ncm findings in the files `git status` lists (staged or unstaged against HEAD, every staged file before
// the first commit, untracked-unignored), so Claude keeps working; exits 0 when none, outside git, or continuing from a stop hook.
// each changed file is checked on its own, so a collision an edited CONTRACTS file causes
// is reported on that file. A disappearing file is skipped without dropping later files;
// a failed git listing and other file inspection or scan failures block the stop rather than passing unchecked files.
// unreadable or non-JSON input exits 1, a non-blocking hook error: without stop_hook_active a block could repeat forever.
let input: { cwd?: string; stop_hook_active?: boolean };
try {
	input = JSON.parse(readFileSync(0, "utf8"));
} catch (cause) {
	console.error(`ncm stop hook could not read its input: ${cause instanceof Error ? cause.message : String(cause)}`);
	process.exit(1);
}
if (input?.stop_hook_active === true) process.exit(0);

const cwd = input?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
let root: string;
try {
	root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
} catch {
	process.exit(0);
}

// @cc [label:ceiling] uncommitted-scope
// files committed during the turn escape this check.
// until: the hook gets a turn-start baseline, then diff against it.
const changed = new Set<string>();
let status: string;
try {
	status = execFileSync("git", ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
} catch (cause) {
	console.error(`ncm could not list changed files: ${cause instanceof Error ? cause.message : String(cause)}`);
	process.exit(2);
}
for (const entry of status.split("\0")) {
	if (entry) changed.add(entry.slice(3));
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
		findings.push({ file, line: 1, message: `could not check file: ${cause instanceof Error ? cause.message : String(cause)}` });
	}
}
if (!findings.length) process.exit(0);

console.error("ncm found contract problems in changed files:");
for (const { file, line, message } of findings) console.error(`${file}:${line}: ${message}`);
console.error("fix the code or the contract, then finish.");
process.exit(2);

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { RepoIdentity } from "./contract.ts";

/**
 * @cc [label:architecture] gate.git-invocation
 * The one way gate modules run git: no shell, no optional locks, the C locale, piped stdio, a bounded
 * buffer and a timeout. A non-zero exit, a timeout or a missing git throws; callers decide what that means.
 */
export function git(
  cwd: string,
  args: readonly string[],
  options: { input?: string; timeoutMs?: number; maxBuffer?: number } = {},
): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input: options.input,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout: options.timeoutMs ?? 10_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
}

/** The work tree, its shared git directory, and the 24-hex key that names per-worktree state under it. */
export function repoIdentity(cwd: string): RepoIdentity {
  const repo_root = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
  const raw = git(cwd, ["rev-parse", "--git-common-dir"]).trim();
  const common_dir = realpathSync(isAbsolute(raw) ? raw : resolve(cwd, raw));
  const key = createHash("sha256").update(`${common_dir}\n${repo_root}`).digest("hex").slice(0, 24);
  return { repo_root, common_dir, key };
}

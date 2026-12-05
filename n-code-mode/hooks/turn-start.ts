import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const unborn = "unborn";

function baselinePath(root: string, sessionId: unknown): string {
  if (
    typeof sessionId !== "string" ||
    !sessionId.length ||
    sessionId.length > 128 ||
    /[^a-z\d_-]/i.test(sessionId)
  ) {
    throw new Error("invalid session_id");
  }
  // Include the exact id in the hash so case-insensitive file systems still separate sessions.
  const key = createHash("sha256").update(root).update("\0").update(sessionId).digest("hex");
  return join(tmpdir(), `ncm-turn-${key}-${sessionId}`);
}

export function readTurnBaseline(root: string, sessionId: string): string | null | undefined {
  const path = baselinePath(root, sessionId);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw cause;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("invalid turn-start baseline file");
    }
    const head = readFileSync(fd, "utf8");
    if (head === unborn) return null;
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
      throw new Error("invalid turn-start baseline commit");
    return head;
  } finally {
    closeSync(fd);
  }
}

function git(args: string[], cwd: string): SpawnSyncReturns<string> {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

function gitOutput(result: SpawnSyncReturns<string>, failure: string): string {
  if (result.status !== 0) throw new Error(result.stderr.trim() || failure);
  return result.stdout.trim();
}

/** Null means Git reported that cwd is outside a work tree, not that the lookup failed. */
export function resolveGitRoot(cwd: string): string | null {
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  if (
    top.status === 128 &&
    (top.stderr.startsWith("fatal: not a git repository (or any ") ||
      top.stderr.trimEnd() === "fatal: this operation must be run in a work tree")
  )
    return null;
  return gitOutput(top, "could not resolve the repository root");
}

function recordTurnStart(): void {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (typeof input?.cwd !== "string" || !input.cwd) throw new Error("missing cwd");
  const root = resolveGitRoot(input.cwd);
  if (root === null) return;
  const path = baselinePath(root, input.session_id);

  const result = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], root);
  let head: string;
  if (result.status === 1 && !result.stderr) {
    // A non-resolving HEAD is unborn only when its branch ref really is absent.
    const ref = gitOutput(git(["symbolic-ref", "HEAD"], root), "could not resolve the HEAD ref");
    const branch = git(["show-ref", "--verify", "--quiet", "--", ref], root);
    if (branch.status !== 1 || branch.stderr) {
      gitOutput(branch, "could not check the HEAD ref");
      throw new Error("HEAD does not name a commit");
    }
    head = unborn;
  } else {
    head = gitOutput(result, "could not resolve the HEAD commit");
  }

  // Publish atomically without following a pre-existing path in the shared temp directory.
  const temporary = `${path}.${randomUUID()}`;
  writeFileSync(temporary, head, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temporary, path);
  } catch (cause) {
    rmSync(temporary, { force: true });
    throw cause;
  }
}

if (import.meta.main) {
  try {
    recordTurnStart();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(
      `ncm turn-start hook could not record the baseline: ${message.replace(/[\r\n]+/g, " ")}`,
    );
    process.exitCode = 1;
  }
}

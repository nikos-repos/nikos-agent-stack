/** Request repository binding, change evidence, baseline blobs and the git scopes the audit resolves. */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { textOf } from "./contract.ts";
import type {
  AddedLine,
  AddedMap,
  AuditOptions,
  AuditScope,
  ChangeSet,
  CreateScope,
  Scope,
  ScopeFile,
  ScopeSave,
  ToolInput,
  Unknown,
} from "./contract.ts";
import { git } from "./git.ts";

// scope reads list whole trees and diffs, so they keep the legacy 64 MiB buffer over git.ts's default.
const maxBuffer = 64 * 1024 * 1024;
const maxBaselinePaths = 2_000;
const maxUntrackedBytes = 16 * 1024 * 1024;
const maxSnapshotBytes = 2 * 1024 * 1024;
const blobHash = /^[a-f0-9]{64}$/;
// Journal IDs come from randomUUID; this also keeps them disjoint from the old flat blob filenames.
const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const incomplete =
  "the restored request lacks complete adjudication evidence; start a fresh request";
const changeTypes: Readonly<Record<string, string>> = {
  a: "added",
  c: "copied",
  d: "deleted",
  m: "modified",
  r: "renamed",
  t: "type_changed",
  u: "unmerged",
};
/** a changed file's flags until git or the baseline says more; spread after `path` and `type`. */
const blankFile = {
  staged: false,
  unstaged: false,
  old_path: null,
  old_mode: null,
  new_mode: null,
  binary: false,
  submodule: false,
};

/** what the journal's snapshot map records for one baseline-dirty path: identity, never content. */
type StoredSnapshot = {
  exists: boolean;
  hash: string | null;
  binary: boolean;
  untracked: boolean;
  large: boolean;
};
type Snapshots = Record<string, StoredSnapshot>;
type FileSnapshot =
  | {
      exists: true;
      hash: string;
      content: string | null;
      binary: boolean;
      untracked: boolean;
      directory?: true;
    }
  | { exists: false; hash: null; content: null; binary: false; untracked: boolean };
type Baseline = {
  sha: string | null;
  dirty: Set<string>;
  snapshots: Snapshots;
  repoRoot: string | null;
  error: string | null;
};
/** a path's bytes before the request first wrote it: null when it did not exist, or why it could not be read. */
type FirstTouch = string | null | { error: string };
/**
 * the active request's binding: its baseline, the journaled snapshot map's hash and first-touch snapshots, whose
 * relative keys resolve against `touchedFrom`.
 */
type Binding = Baseline & {
  requestId: string | undefined;
  snapshotsHash: string | null;
  firstTouch: Map<string, FirstTouch>;
  touchedFrom: string | null;
};
/** a scope to resolve; a request scope also leaves out the baseline dirt it is handed. */
type ResolveOptions = AuditOptions & { dirty?: ReadonlySet<string>; snapshots?: Snapshots };
/** one scope resolution in progress: its repository, folder pathspec and the files and lines found. */
type Scan = { repoRoot: string; paths: string[]; records: Map<string, ScopeFile>; added: AddedMap };

const run = (cwd: string, args: readonly string[], input?: string): string =>
  git(cwd, args, { input, maxBuffer });
const unknown = (reason: string): Unknown => ({ state: "unknown", reason });
const errorCode = (error: unknown): string =>
  textOf((error as { code?: unknown } | null)?.code ?? "").toLowerCase();
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hashContent = (content: string): string => sha256(content).slice(0, 16);
const linesOf = (content: string): AddedLine[] =>
  content.split("\n").map((text, index) => ({ line: index + 1, text }));
const normalizePath = (path: string): string => path.replace(/^\.\//, "");
const noBaseline = (): Baseline => ({
  sha: null,
  dirty: new Set(),
  snapshots: {},
  repoRoot: null,
  error: null,
});
const freshBinding = (): Binding => ({
  ...noBaseline(),
  requestId: undefined,
  snapshotsHash: null,
  firstTouch: new Map(),
  touchedFrom: null,
});

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
/** the lines of `after` that `before` does not hold, counted as a multiset: reordering adds nothing. */
function addedSince(before: string, after: string): AddedLine[] {
  const remaining = new Map<string, number>();
  for (const line of before.split("\n")) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const added: AddedLine[] = [];
  const lines = after.split("\n");
  for (let line = 0; line < lines.length; line++) {
    const count = remaining.get(lines[line]) ?? 0;
    if (count) remaining.set(lines[line], count - 1);
    else added.push({ line: line + 1, text: lines[line] });
  }
  return added;
}
/** the `+` lines of a unified diff, keyed by new path and numbered as lines of the new file. */
function parseDiffAdditions(diff: string, out: AddedMap): void {
  let lines: AddedLine[] | null = null;
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim();
      const file = path === "/dev/null" ? "" : path.replace(/^b\//, "");
      lines = file ? (out.get(file) ?? []) : null;
      if (lines) out.set(file, lines);
      continue;
    }
    if (raw.startsWith("@@")) {
      const match = raw.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) newLine = Number(match[1]);
      continue;
    }
    if (!lines) continue;
    if (raw.startsWith("+")) lines.push({ line: newLine++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) newLine++;
  }
}
/** a file's text for first-touch comparison; null when missing, not a regular file or over 2 MiB. */
function readSnapshot(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxSnapshotBytes) return null;
    const content = readFileSync(path, "utf8");
    return content.length > maxSnapshotBytes ? null : content;
  } catch (error) {
    if (["enoent", "enotdir"].includes(errorCode(error))) return null;
    throw error;
  }
}

function resolveRef(cwd: string, ref: string | undefined): string {
  if (typeof ref !== "string" || ref.includes("\0") || ref.includes("\r") || ref.includes("\n"))
    throw new Error("invalid git ref");
  const sha = run(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error(`could not resolve git ref: ${ref}`);
  return sha;
}
/** the commits a scope diffs, and the resolved shas `AuditScope.resolved` reports for them. */
function diffArgs(
  options: ResolveOptions,
  repoRoot: string,
): { args: string[]; resolved: Record<string, unknown> } {
  const head = resolveRef(repoRoot, "HEAD");
  if (options.kind === "request") {
    const base = options.base ? resolveRef(repoRoot, options.base) : head;
    return { args: [base], resolved: { head, base } };
  }
  if (options.kind === "uncommitted") return { args: [head], resolved: { head } };
  if (options.kind === "base") {
    const base = run(repoRoot, ["merge-base", resolveRef(repoRoot, options.base), head]).trim();
    if (!base) throw new Error(`could not resolve merge base: ${options.base}`);
    return { args: [base, head], resolved: { head, base } };
  }
  const commit = resolveRef(repoRoot, options.commit);
  const parents = run(repoRoot, ["rev-list", "--parents", "-n", "1", commit]).trim().split(/\s+/);
  const parent = parents[1] || null;
  const base = parent || run(repoRoot, ["hash-object", "-t", "tree", "--stdin"], "").trim();
  return { args: [base, commit], resolved: { head: commit, base: parent } };
}
function pathArgs(folder: string | undefined): string[] {
  if (!folder) return [];
  if (folder.includes("\u0000")) throw new Error("invalid folder filter");
  return ["--", folder.replace(/^\.\//, "")];
}
function parseNameStatus(raw: string, staged: boolean | null, out: Map<string, ScopeFile>): void {
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    if (!status) continue;
    const oldPath = status[0] === "R" || status[0] === "C" ? fields[i++] : null;
    const path = fields[i++];
    if (!path) continue;
    const type = changeTypes[status[0].toLowerCase()] || "unknown";
    const current: ScopeFile = out.get(path) ?? { path, type, ...blankFile };
    current.type = type;
    if (staged === true) current.staged = true;
    if (staged === false) current.unstaged = true;
    if (oldPath) current.old_path = oldPath;
    out.set(path, current);
  }
}
function parseRaw(raw: string, out: Map<string, ScopeFile>): void {
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const header = fields[i++];
    if (!header || !header.startsWith(":")) continue;
    const match = header.match(/^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([a-z]\d*)$/i);
    if (!match) continue;
    const oldPath = /^[rc]/i.test(match[3]) ? fields[i++] : null;
    const path = fields[i++];
    const current = out.get(path);
    if (!current) continue;
    current.old_mode = match[1];
    current.new_mode = match[2];
    current.submodule = match[1] === "160000" || match[2] === "160000";
    if (oldPath) current.old_path = oldPath;
  }
}
function parseNumstat(raw: string, out: Map<string, ScopeFile>): void {
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length - 1; i++) {
    const match = fields[i].match(/^([^\t]+)\t([^\t]+)\t(.*)$/s);
    if (!match) continue;
    let path = match[3];
    if (!path) {
      i += 2;
      path = fields[i];
    }
    const current = out.get(path);
    if (current) current.binary = match[1] === "-" || match[2] === "-";
  }
}
function collectDiff(scan: Scan, args: string[]): void {
  const common = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames"];
  const diff = (...format: string[]): string =>
    run(scan.repoRoot, [...common, ...format, ...args, ...scan.paths]);
  parseNameStatus(diff("--name-status", "-z"), null, scan.records);
  parseRaw(diff("--raw", "-z"), scan.records);
  parseNumstat(diff("--numstat", "-z"), scan.records);
  parseDiffAdditions(diff("-U0", "--diff-filter=ACMR"), scan.added);
}
function markWorktreeFlags({ repoRoot, paths, records }: Scan): void {
  for (const [args, field] of [
    [["diff", "--name-status", "-z", ...paths], "unstaged"],
    [["diff", "--cached", "--name-status", "-z", ...paths], "staged"],
  ] as const) {
    const parsed = new Map<string, ScopeFile>();
    parseNameStatus(run(repoRoot, args), field === "staged", parsed);
    for (const [path, value] of parsed) {
      const current = records.get(path);
      if (!current) continue;
      current[field] = true;
      if (value.old_path) current.old_path = value.old_path;
    }
  }
}

function hashFile(absolute: string): { hash: string; binary: boolean } {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(absolute, "r");
  let binary = false;
  try {
    for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      const chunk = buffer.subarray(0, size);
      binary ||= chunk.includes(0);
      hash.update(chunk);
    }
  } finally {
    closeSync(fd);
  }
  return { hash: hash.digest("hex"), binary };
}
function blobStore(repoRoot: string, requestId: string | undefined): string {
  if (typeof requestId !== "string" || !requestIdPattern.test(requestId))
    throw new Error("invalid request ID for baseline blob store");
  const common = run(repoRoot, ["rev-parse", "--git-common-dir"]).trim();
  return join(resolve(repoRoot, common), "omp-gates", "blobs", requestId);
}
function putBlob(store: string, hash: string, content: string): void {
  const path = join(store, hash);
  if (lstatSync(path, { throwIfNoEntry: false })) return;
  mkdirSync(store, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, path);
}
function getBlob(store: string, hash: string | null): string {
  if (typeof hash !== "string" || !blobHash.test(hash))
    throw new Error("invalid baseline content hash");
  try {
    return readFileSync(join(store, hash), "utf8");
  } catch (error) {
    if (errorCode(error) === "enoent")
      throw new Error(`baseline content ${hash} is missing from ${store}`);
    throw error;
  }
}
/**
 * @cc [label:product] scope-baseline-json-store
 * The journal carries only hashes; baseline text and the snapshot map share a content-addressed store for that
 * request under the git common dir. A restored request keeps its blobs until it closes or recovery abandons it.
 * A session that crashes and is never resumed leaves its request directory behind.
 */
function putBaselineBlob(repoRoot: string, requestId: string, json: unknown): string {
  const content = JSON.stringify(json);
  const hash = sha256(content);
  putBlob(blobStore(repoRoot, requestId), hash, content);
  return hash;
}
/**
 * @cc [label:product] scope-baseline-json-load
 * Read only this request's snapshot map. Invalid hashes, missing blobs and invalid JSON return null for journal
 * recovery; any other read failure throws.
 */
function getBaselineBlob(repoRoot: string, requestId: string, hash: string | null): unknown {
  if (typeof hash !== "string" || !blobHash.test(hash)) return null;
  const path = join(blobStore(repoRoot, requestId), hash);
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "enoent") return null;
    throw error;
  }
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function snapshot(repoRoot: string, path: string, untracked = false): FileSnapshot {
  const absolute = resolve(repoRoot, path);
  try {
    const stat = lstatSync(absolute);
    const opaque = { exists: true, content: null, binary: true, untracked } as const;
    // git lists an untracked nested repository as a directory; keep it opaque, as git does.
    if (stat.isDirectory()) return { ...opaque, hash: "directory", directory: true };
    if (stat.isSymbolicLink()) return { ...opaque, hash: sha256(readlinkSync(absolute)) };
    if (stat.size > maxSnapshotBytes) {
      const large = hashFile(absolute);
      return { exists: true, hash: large.hash, content: null, binary: large.binary, untracked };
    }
    const buffer = readFileSync(absolute);
    const binary = buffer.includes(0);
    const content = binary ? null : buffer.toString("utf8");
    return { exists: true, hash: sha256(buffer), content, binary, untracked };
  } catch (error) {
    if (errorCode(error) === "enoent")
      return { exists: false, hash: null, content: null, binary: false, untracked };
    throw error;
  }
}
// baseline dirt is skipped here; the exclusion pass snapshots it once and admits it only when it changed.
function collectUntracked(scan: Scan, dirty: ReadonlySet<string>): void {
  const { repoRoot, records, added } = scan;
  const raw = run(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", ...scan.paths]);
  const paths = raw.split("\0").filter((path) => path && !dirty.has(path));
  if (paths.length > maxBaselinePaths)
    throw new Error(
      `more than ${maxBaselinePaths} untracked paths; gitignore generated or scratch trees`,
    );
  let bytes = 0;
  for (const path of paths) {
    bytes += lstatSync(resolve(repoRoot, path), { throwIfNoEntry: false })?.size ?? 0;
    if (bytes > maxUntrackedBytes)
      throw new Error(
        `more than ${maxUntrackedBytes} untracked bytes; gitignore generated or scratch trees`,
      );
  }
  for (const path of paths) {
    const current = snapshot(repoRoot, path, true);
    const nested = current.exists && current.directory === true;
    const type = nested ? "nested_repo" : "untracked";
    const binary = current.binary && !nested;
    records.set(path, { path, type, ...blankFile, unstaged: true, binary });
    if (current.content !== null) added.set(path, linesOf(current.content));
    else if (!current.binary)
      throw new Error(`untracked text file is too large to adjudicate: ${path}`);
  }
}
function freeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const item of Object.values(value)) freeze(item);
  return value;
}
function matchesFolder(path: string, folder: string | undefined): boolean {
  if (!folder) return true;
  const normalized = folder.replace(/^\.\//, "").replace(/\/+$/, "");
  return path === normalized || path.startsWith(`${normalized}/`);
}

/**
 * @cc [label:product] scope-git-absence
 * repoRootOf returns null only when git answers that the path lies outside every work tree ("not a git
 * repository", or "this operation must be run in a work tree" for a bare repository or a path inside a .git
 * directory), or when the directory or the git binary is missing; any other git failure throws. captureBaseline
 * also treats a repository without a first commit as no git and reports every other failure as `error` while
 * keeping git mode.
 */
function repoRootOf(cwd: string): string | null {
  try {
    return run(cwd, ["rev-parse", "--show-toplevel"]).trim() || null;
  } catch (error) {
    // LC_ALL=C in git() keeps these messages untranslated; a missing directory or git binary is ENOENT.
    const outside =
      /^fatal: (?:not a git repository|this operation must be run in a work tree)/m.test(
        textOf((error as { stderr?: unknown } | null)?.stderr ?? ""),
      );
    if (outside || errorCode(error) === "enoent") return null;
    throw error;
  }
}
function captureBaseline(cwd: string, requestId: string): Baseline {
  let repoRoot: string | null = null;
  let sha: string | null = null;
  try {
    const root = repoRootOf(cwd);
    if (!root) return noBaseline();
    repoRoot = root;
    try {
      sha = run(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).trim();
    } catch (error) {
      // `--quiet` reports an unborn HEAD as exit status 1 with no message; every other failure exits 128.
      if ((error as { status?: unknown } | null)?.status === 1) return noBaseline();
      throw error;
    }
    const porcelain = run(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const fields = porcelain.split("\0");
    const dirty = new Set<string>();
    const snapshots: Snapshots = {};
    const store = blobStore(root, requestId);
    const record = (path: string, untracked: boolean): void => {
      const snap = snapshot(root, path, untracked);
      if (snap.content !== null) putBlob(store, snap.hash, snap.content);
      const { exists, hash, binary } = snap;
      const large = exists && !binary && snap.content === null;
      snapshots[path] = { exists, hash, binary, untracked, large };
    };
    for (let i = 0; i < fields.length - 1; i++) {
      const field = fields[i];
      if (field.length < 4) continue;
      if (dirty.size >= maxBaselinePaths)
        throw new Error(
          `more than ${maxBaselinePaths} dirty paths; gitignore generated or scratch trees`,
        );
      const status = field.slice(0, 2);
      const path = field.slice(3);
      dirty.add(path);
      record(path, status === "??");
      if (/[rc]/i.test(status) && fields[i + 1]) {
        const oldPath = fields[++i];
        dirty.add(oldPath);
        record(oldPath, false);
      }
    }
    return { sha, dirty, snapshots, repoRoot, error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const failure = `request baseline unavailable: ${detail}`;
    return { sha, dirty: new Set(), snapshots: {}, repoRoot, error: failure };
  }
}

/** drop baseline dirt from the scope, then admit each path whose bytes left its baseline snapshot. */
function admitBaselineDirt(scan: Scan, options: ResolveOptions): void {
  const { repoRoot, records, added } = scan;
  const snapshots = options.snapshots ?? {};
  let store: string | null = null;
  for (const path of options.dirty ?? []) {
    const observed = records.get(path);
    records.delete(path);
    added.delete(path);
    const before = snapshots[path];
    if (!before || !matchesFolder(path, options.folder)) continue;
    const after = snapshot(repoRoot, path, before.untracked);
    if (before.exists === after.exists && before.hash === after.hash) continue;
    if (before.large || (after.exists && after.content === null && !after.binary))
      throw new Error(`baseline-dirty text file is too large to adjudicate: ${path}`);
    const type = !after.exists
      ? "deleted"
      : !before.exists
        ? "added"
        : before.untracked
          ? "untracked"
          : "modified";
    const kept = observed ?? { path, type, ...blankFile, unstaged: true };
    records.set(path, { ...kept, type, binary: after.binary });
    if (!after.exists || after.content === null) continue;
    if (!before.exists || before.binary) {
      added.set(path, linesOf(after.content));
      continue;
    }
    store ??= blobStore(repoRoot, options.requestId);
    const lines = addedSince(getBlob(store, before.hash), after.content);
    if (lines.length) added.set(path, lines);
  }
}
function resolveScope(options: ResolveOptions): AuditScope {
  const repoRoot = run(options.cwd || ".", ["rev-parse", "--show-toplevel"]).trim();
  const { args, resolved } = diffArgs(options, repoRoot);
  const paths = pathArgs(options.folder);
  const scan: Scan = { repoRoot, paths, records: new Map(), added: new Map() };
  collectDiff(scan, args);
  if (options.kind === "request" || options.kind === "uncommitted") {
    markWorktreeFlags(scan);
    collectUntracked(scan, options.dirty ?? new Set());
  }
  admitBaselineDirt(scan, options);
  const files = [...scan.records.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  const additions = Object.fromEntries(
    [...scan.added.entries()]
      .filter(([path]) => scan.records.has(path))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  const identity = {
    version: 1,
    kind: options.kind,
    repo_root: repoRoot,
    resolved,
    folder: options.folder || null,
    files,
    added: additions,
  };
  return freeze({ ...identity, digest: sha256(JSON.stringify(identity)) });
}

/** what the first-touched paths changed: a path that did not exist counts whole, others by `addedSince`. */
function firstTouchDiff(snapshots: ReadonlyMap<string, FirstTouch>, cwd: string) {
  const changed = new Set<string>();
  const added: AddedMap = new Map();
  for (const [path, before] of snapshots) {
    if (before !== null && typeof before !== "string")
      throw new Error(`first-touch snapshot for ${path} was unreadable: ${before.error}`);
    const after = readSnapshot(isAbsolute(path) ? path : resolve(cwd, path));
    if (after === null) continue;
    if (before === null) {
      changed.add(path);
      added.set(path, linesOf(after));
      continue;
    }
    if (hashContent(before) === hashContent(after)) continue;
    changed.add(path);
    const lines = addedSince(before, after);
    if (lines.length) added.set(path, lines);
  }
  return { changed, added };
}
/** a claim matches a changed path as written, relative to cwd or the repository root, or absolute. */
function claimMatcher(changed: ReadonlySet<string>, repoRoot: string | null, cwd: string) {
  const normalized = new Set([...changed].map(normalizePath));
  if (!repoRoot) return (claimed: string) => normalized.has(normalizePath(claimed));
  const absolute = new Set([...changed].map((file) => resolve(repoRoot, normalizePath(file))));
  return (claimed: string) => {
    const path = normalizePath(claimed);
    return (
      normalized.has(path) ||
      (isAbsolute(path)
        ? absolute.has(path)
        : absolute.has(resolve(cwd, path)) || absolute.has(resolve(repoRoot, path)))
    );
  };
}
function existingDirectory(path: string): string | null {
  let candidate = path;
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
  try {
    return statSync(candidate).isDirectory() ? candidate : dirname(candidate);
  } catch {
    return null;
  }
}
/**
 * the mode `git add` would record for a path git does not track yet: a symlink, or a file whose executable bit
 * counts only while git trusts it (core.fileMode); "absent" when the path is gone.
 */
function untrackedMode(path: string, executableBit: boolean): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "absent";
  if (stat.isSymbolicLink()) return "120000";
  return executableBit && stat.mode & 0o100 ? "100755" : "100644";
}
/**
 * hashes the current content and the git-recorded mode of every path changed since the baseline, so committing
 * the work keeps the key and a verifier that only chmods a file still changes it, where git tracks that. A symlink
 * counts by its link text, as git records it, never by what it points to.
 */
function treeKey(cwd: string, baselineSha: string): string {
  const list = (args: string[]): string[] =>
    git(cwd, args, { timeoutMs: 5_000 }).split("\0").filter(Boolean);
  // --raw gives each changed path's work-tree mode as git sees it, which honours core.fileMode.
  const raw = list(["diff", "--raw", "--no-renames", "-z", baselineSha]);
  const modeOf = new Map<string, string>();
  for (let index = 0; index + 1 < raw.length; index += 2)
    modeOf.set(raw[index + 1], raw[index].split(" ")[1]);
  const untracked = list(["ls-files", "-o", "--exclude-standard", "-z"]);
  if (untracked.length) {
    const fileMode = git(cwd, ["config", "--type=bool", "--default=true", "core.fileMode"]);
    for (const path of untracked)
      modeOf.set(path, untrackedMode(resolve(cwd, path), fileMode.trim() === "true"));
  }
  const paths = [...modeOf.keys()].sort();
  const hashOf = new Map<string, string>();
  const files: string[] = [];
  for (const path of paths) {
    // a path git reports deleted (mode 000000) stays in the key but is not read: once its parent directory has
    // become a file, looking it up fails with ENOTDIR although nothing is unreadable.
    if (modeOf.get(path) === "000000") continue;
    const absolute = resolve(cwd, path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) hashOf.set(path, sha256(readlinkSync(absolute)));
    else if (stat?.isFile()) files.push(path);
  }
  const input = files.join("\n");
  const hashes = files.length
    ? git(cwd, ["hash-object", "--stdin-paths"], { input, timeoutMs: 5_000 }).trim().split("\n")
    : [];
  for (const [index, path] of files.entries()) hashOf.set(path, hashes[index]);
  return hashContent(
    paths.map((path) => `${path}:${modeOf.get(path)}:${hashOf.get(path) ?? "absent"}`).join("\n"),
  );
}
let unknownKeySequence = 0;
/** a key no other fingerprint equals, so an unreadable tree never matches a verified one. */
const unknownKey = (): string => `unknown:${Date.now()}:${unknownKeySequence++}`;

/**
 * @cc [label:product] scope-request-binding
 * The first `bind` for a request id the scope does not hold starts that request from nothing, as agent_start
 * did: a capture failure there becomes the request's binding error, which `changes` reports, and later binds
 * return null. A later `bind` for the same request skips candidates whose capture failed before resolving a
 * commit; when none binds, it returns their failures as `repository binding skipped <candidate>: <error>`, one
 * per line. `changes` and `touch` report failures as `String(error)`; `discard` throws when the blob store
 * cannot be located, and the caller logs it.
 */
class RequestScope implements Scope {
  private binding = freshBinding();
  reset(): void {
    this.binding = freshBinding();
  }
  candidates(input: ToolInput, cwd: string): string[] {
    const declaredCwd = input.cwd ? existingDirectory(resolve(cwd, input.cwd)) : null;
    const nearest = (path: string): string | null =>
      existingDirectory(isAbsolute(path) ? path : resolve(declaredCwd ?? cwd, path));
    const found = [
      declaredCwd,
      input.path ? nearest(input.path) : null,
      ...(input.paths ?? []).map(nearest),
      existingDirectory(cwd),
    ];
    return [...new Set(found.filter((path): path is string => path !== null))];
  }
  bind(candidates: readonly string[], requestId: string): ScopeSave | Unknown | null {
    const opening = requestId !== this.binding.requestId;
    if (opening) this.reset();
    const binding = this.binding;
    binding.requestId = requestId;
    if (binding.sha !== null || binding.error !== null) return null;
    const skipped: string[] = [];
    for (const candidate of candidates) {
      const baseline = captureBaseline(candidate, requestId);
      if (baseline.sha === null && !(opening && baseline.error !== null)) {
        if (baseline.error !== null)
          skipped.push(`repository binding skipped ${candidate}: ${baseline.error}`);
        continue;
      }
      Object.assign(binding, baseline);
      if (baseline.repoRoot !== null && baseline.sha !== null)
        try {
          binding.snapshotsHash = putBaselineBlob(baseline.repoRoot, requestId, baseline.snapshots);
        } catch (error) {
          binding.error ??= String(error);
        }
      if (binding.error !== null && (binding.sha === null || binding.repoRoot === null))
        return unknown(binding.error);
      return this.saved();
    }
    return skipped.length ? unknown(skipped.join("\n")) : null;
  }
  touch(path: string, cwd: string): void | (Unknown & { key: string }) {
    const { sha, repoRoot, firstTouch } = this.binding;
    const absolute = isAbsolute(path) ? path : resolve(cwd, path);
    const outside = repoRoot !== null && !isInside(repoRoot, absolute);
    const key = isInside(cwd, absolute) ? normalizePath(relative(cwd, absolute)) : absolute;
    if ((sha !== null && !outside) || firstTouch.has(key)) return;
    this.binding.touchedFrom = cwd;
    try {
      firstTouch.set(key, readSnapshot(absolute));
    } catch (error) {
      firstTouch.set(key, { error: String(error) });
      return { ...unknown(String(error)), key };
    }
  }
  changes(cwd: string): ChangeSet | Unknown {
    const { sha, dirty, snapshots, error, repoRoot, requestId, firstTouch } = this.binding;
    try {
      if (error !== null) throw new Error(error);
      const root = repoRoot ?? cwd;
      const scope =
        sha === null
          ? null
          : resolveScope({ kind: "request", cwd: root, base: sha, requestId, dirty, snapshots });
      const files = new Set(scope?.files.map((file) => file.path));
      const added = new Map<string, readonly AddedLine[]>(Object.entries(scope?.added ?? {}));
      const external = firstTouchDiff(firstTouch, cwd);
      // a bound request's own paths are repository-relative, so a first-touched path is named absolutely.
      const named = (path: string): string => (repoRoot === null ? path : resolve(cwd, path));
      for (const path of external.changed) files.add(named(path));
      for (const [path, lines] of external.added) added.set(named(path), lines);
      // without git, only the paths the request first-touched can be judged.
      const watched = new Set([...firstTouch.keys()].map(normalizePath));
      return {
        git: scope !== null,
        root,
        files,
        added,
        scope,
        has: claimMatcher(files, repoRoot, cwd),
        judges: (claimed) => scope !== null || watched.has(normalizePath(claimed)),
      };
    } catch (failure) {
      return unknown(String(failure));
    }
  }
  fingerprint(cwd: string): { key: string; error: string | null } {
    const { sha, firstTouch, touchedFrom } = this.binding;
    try {
      // no core.fileMode applies outside the bound repository, so the executable bit counts.
      const parts = [...firstTouch.keys()].sort().map((path) => {
        const absolute = isAbsolute(path) ? path : resolve(touchedFrom ?? cwd, path);
        // hashed whole: the snapshot reader skips large files and decodes the rest as text.
        const isFile = statSync(absolute, { throwIfNoEntry: false })?.isFile();
        return `${path}:${untrackedMode(absolute, true)}:${isFile ? hashFile(absolute).hash : "none"}`;
      });
      if (sha !== null) parts.push(treeKey(cwd, sha));
      return { key: parts.length ? hashContent(parts.join("\n")) : unknownKey(), error: null };
    } catch (error) {
      return { key: unknownKey(), error: String(error) };
    }
  }
  saved(): ScopeSave | null {
    const { sha, error, repoRoot, dirty, snapshotsHash } = this.binding;
    if (sha === null && error === null) return null;
    return {
      repo_root: repoRoot,
      baseline_sha: sha,
      baseline_dirty: [...dirty].sort(),
      baseline_snapshots_hash: snapshotsHash,
    };
  }
  restore(
    saved: ScopeSave,
    requestId: string,
    unreadable: ReadonlyArray<{ path: string; error: string }>,
  ): void | Unknown {
    let snapshots: unknown = null;
    if (saved.repo_root && requestId)
      try {
        snapshots = getBaselineBlob(saved.repo_root, requestId, saved.baseline_snapshots_hash);
      } catch (error) {
        return unknown(`the restored request baseline could not be read: ${String(error)}`);
      }
    const object = typeof snapshots === "object" && snapshots !== null && !Array.isArray(snapshots);
    if (saved.baseline_sha === null || !object) return unknown(incomplete);
    // the request this scope already holds keeps its first-touch snapshots; any other starts from nothing.
    if (requestId !== this.binding.requestId || saved.repo_root !== this.binding.repoRoot)
      this.reset();
    const binding = this.binding;
    for (const { path, error } of unreadable) binding.firstTouch.set(path, { error });
    binding.requestId = requestId;
    binding.sha = saved.baseline_sha;
    binding.dirty = new Set(saved.baseline_dirty);
    binding.snapshots = snapshots as Snapshots;
    binding.snapshotsHash = saved.baseline_snapshots_hash;
    binding.repoRoot = saved.repo_root;
  }
  discard(repoRoot: string | null, requestId: string | null): void {
    if (!repoRoot || !requestId) return;
    rmSync(blobStore(repoRoot, requestId), { recursive: true, force: true });
  }
  audit(options: AuditOptions): AuditScope {
    return resolveScope(options);
  }
}

export const createScope: CreateScope = () => new RequestScope();

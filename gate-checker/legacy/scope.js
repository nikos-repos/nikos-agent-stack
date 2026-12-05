import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import {
  contentToAdded,
  diffByLineSet,
  parseDiffAdditions,
  isRecord,
  isText,
} from "./predicates.js";

const max_buffer = 64 * 1024 * 1024;
const max_baseline_paths = 2_000;
const max_untracked_bytes = 16 * 1024 * 1024;
const scope_kinds = new Set(["request", "uncommitted", "base", "commit"]);
const blob_hash = /^[a-f0-9]{64}$/;

function git(cwd, args, input) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    timeout: 10_000,
    maxBuffer: max_buffer,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function resolve_ref(cwd, ref) {
  if (!isText(ref) || ref.includes("\0") || ref.includes("\r") || ref.includes("\n"))
    throw new Error("invalid git ref");
  const sha = git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error(`could not resolve git ref: ${ref}`);
  return sha;
}
function diff_args(options, repo_root) {
  const head = resolve_ref(repo_root, "HEAD");
  const resolved = { head };
  if (options.kind === "request") {
    const base = options.baseline_sha ? resolve_ref(repo_root, options.baseline_sha) : head;
    resolved.base = base;
    return { args: [base], resolved };
  }
  if (options.kind === "uncommitted") return { args: [head], resolved };
  if (options.kind === "base") {
    const requested = resolve_ref(repo_root, options.base_ref);
    const base = git(repo_root, ["merge-base", requested, head]).trim();
    if (!base) throw new Error(`could not resolve merge base: ${options.base_ref}`);
    resolved.base = base;
    return { args: [base, head], resolved };
  }
  const commit = resolve_ref(repo_root, options.commit_ref);
  const parents = git(repo_root, ["rev-list", "--parents", "-n", "1", commit]).trim().split(/\s+/);
  const parent = parents[1] || null;
  resolved.base = parent;
  resolved.head = commit;
  const base = parent || git(repo_root, ["hash-object", "-t", "tree", "--stdin"], "").trim();
  return { args: [base, commit], resolved };
}
function path_args(folder) {
  if (!folder) return [];
  if (folder.includes("\u0000")) throw new Error("invalid folder filter");
  return ["--", folder.replace(/^\.\//, "")];
}
function change_type(status) {
  return (
    {
      a: "added",
      c: "copied",
      d: "deleted",
      m: "modified",
      r: "renamed",
      t: "type_changed",
      u: "unmerged",
    }[status[0].toLowerCase()] || "unknown"
  );
}
function parse_name_status(raw, staged, out) {
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    if (!status) continue;
    const renamed = status[0] === "R" || status[0] === "C";
    const old_path = renamed ? fields[i++] : null;
    const path = fields[i++];
    if (!path) continue;
    const current = out.get(path) || {
      path,
      type: change_type(status),
      staged: false,
      unstaged: false,
      old_path: null,
      old_mode: null,
      new_mode: null,
      binary: false,
      submodule: false,
    };
    current.type = change_type(status);
    if (staged === true) current.staged = true;
    if (staged === false) current.unstaged = true;
    if (old_path) current.old_path = old_path;
    out.set(path, current);
  }
}
function parse_raw(raw, out) {
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const header = fields[i++];
    if (!header || !header.startsWith(":")) continue;
    const match = header.match(/^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([a-z]\d*)$/i);
    if (!match) continue;
    const old_path = /^[rc]/i.test(match[3]) ? fields[i++] : null;
    const path = fields[i++];
    const current = out.get(path);
    if (!current) continue;
    current.old_mode = match[1];
    current.new_mode = match[2];
    current.submodule = match[1] === "160000" || match[2] === "160000";
    if (old_path) current.old_path = old_path;
  }
}
function parse_numstat(raw, out) {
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
function collect_diff(repo_root, args, folder, records, added) {
  const common = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames"];
  const paths = path_args(folder);
  parse_name_status(
    git(repo_root, [...common, "--name-status", "-z", ...args, ...paths]),
    null,
    records,
  );
  parse_raw(git(repo_root, [...common, "--raw", "-z", ...args, ...paths]), records);
  parse_numstat(git(repo_root, [...common, "--numstat", "-z", ...args, ...paths]), records);
  parseDiffAdditions(
    git(repo_root, [...common, "-U0", "--diff-filter=ACMR", ...args, ...paths]),
    added,
  );
}
function mark_worktree_flags(repo_root, folder, records) {
  const paths = path_args(folder);
  for (const [args, field] of [
    [["diff", "--name-status", "-z", ...paths], "unstaged"],
    [["diff", "--cached", "--name-status", "-z", ...paths], "staged"],
  ]) {
    const parsed = new Map();
    parse_name_status(git(repo_root, args), field === "staged", parsed);
    for (const [path, value] of parsed) {
      const current = records.get(path);
      if (!current) continue;
      current[field] = true;
      if (value.old_path) current.old_path = value.old_path;
    }
  }
}
function hash_file(absolute) {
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
function blob_store(repo_root, request_id) {
  // Journal IDs come from randomUUID; this also keeps them disjoint from the old flat blob filenames.
  if (
    typeof request_id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(request_id)
  )
    throw new Error("invalid request ID for baseline blob store");
  const common = git(repo_root, ["rev-parse", "--git-common-dir"]).trim();
  return join(resolvePath(repo_root, common), "omp-gates", "blobs", request_id);
}
function put_blob(store, hash, content) {
  const path = join(store, hash);
  if (lstatSync(path, { throwIfNoEntry: false })) return;
  mkdirSync(store, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, path);
}
function get_blob(store, hash) {
  if (typeof hash !== "string" || !blob_hash.test(hash))
    throw new Error("invalid baseline content hash");
  try {
    return readFileSync(join(store, hash), "utf8");
  } catch (error) {
    if (String(error?.code ?? "").toLowerCase() === "enoent")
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
export function putbaselineblob(repo_root, request_id, json) {
  const content = JSON.stringify(json);
  const hash = createHash("sha256").update(content).digest("hex");
  put_blob(blob_store(repo_root, request_id), hash, content);
  return hash;
}
/**
 * @cc [label:product] scope-baseline-json-load
 * Read only this request's snapshot map. Invalid hashes, missing blobs and invalid JSON return null for journal
 * recovery; any other read failure throws.
 */
export function getbaselineblob(repo_root, request_id, hash) {
  if (typeof hash !== "string" || !blob_hash.test(hash)) return null;
  const path = join(blob_store(repo_root, request_id), hash);
  let source;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (String(error?.code ?? "").toLowerCase() === "enoent") return null;
    throw error;
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function removebaselineblobs(repo_root, request_id) {
  rmSync(blob_store(repo_root, request_id), { recursive: true, force: true });
}

// what the journal records for one baseline-dirty path: identity, never content.
function stored(snap) {
  return {
    exists: snap.exists,
    hash: snap.hash,
    binary: snap.binary,
    untracked: snap.untracked,
    large: snap.exists && !snap.binary && snap.content === null,
  };
}
function snapshot(repo_root, path, untracked = false) {
  const absolute = resolvePath(repo_root, path);
  try {
    const stat = lstatSync(absolute);
    // git lists an untracked nested repository as a directory; keep it opaque, as git does.
    if (stat.isDirectory())
      return {
        exists: true,
        hash: "directory",
        content: null,
        binary: true,
        directory: true,
        untracked,
      };
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(absolute);
      return {
        exists: true,
        hash: createHash("sha256").update(target).digest("hex"),
        content: null,
        binary: true,
        untracked,
      };
    }
    if (stat.size > 2 * 1024 * 1024) {
      const large = hash_file(absolute);
      return { exists: true, hash: large.hash, content: null, binary: large.binary, untracked };
    }
    const buffer = readFileSync(absolute);
    const binary = buffer.includes(0);
    return {
      exists: true,
      hash: createHash("sha256").update(buffer).digest("hex"),
      content: binary ? null : buffer.toString("utf8"),
      binary,
      untracked,
    };
  } catch (error) {
    if (String(error?.code ?? "").toLowerCase() === "enoent")
      return { exists: false, hash: null, content: null, binary: false, untracked };
    throw error;
  }
}
// baseline dirt is skipped here; the exclusion pass snapshots it once and admits it only when it changed.
function collect_untracked(repo_root, folder, records, added, baseline_dirty) {
  const raw = git(repo_root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...path_args(folder),
  ]);
  const paths = raw.split("\0").filter((path) => path && !baseline_dirty.has(path));
  if (paths.length > max_baseline_paths)
    throw new Error(
      `more than ${max_baseline_paths} untracked paths; gitignore generated or scratch trees`,
    );
  let bytes = 0;
  for (const path of paths) {
    try {
      bytes += lstatSync(resolvePath(repo_root, path)).size;
    } catch (error) {
      if (String(error?.code ?? "").toLowerCase() !== "enoent") throw error;
    }
    if (bytes > max_untracked_bytes)
      throw new Error(
        `more than ${max_untracked_bytes} untracked bytes; gitignore generated or scratch trees`,
      );
  }
  for (const path of paths) {
    const current = snapshot(repo_root, path, true);
    const nested = current.directory === true;
    records.set(path, {
      path,
      type: nested ? "nested_repo" : "untracked",
      staged: false,
      unstaged: true,
      old_path: null,
      old_mode: null,
      new_mode: null,
      binary: current.binary && !nested,
      submodule: false,
    });
    if (current.content !== null) {
      for (const [key, lines] of contentToAdded(path, current.content)) added.set(key, lines);
    } else if (!current.binary)
      throw new Error(`untracked text file is too large to adjudicate: ${path}`);
  }
}
function freeze(value) {
  if (value === null || (!isRecord(value) && !Array.isArray(value)) || Object.isFrozen(value))
    return value;
  Object.freeze(value);
  for (const item of Object.values(value)) freeze(item);
  return value;
}
function matches_folder(path, folder) {
  if (!folder) return true;
  const normalized = folder.replace(/^\.\//, "").replace(/\/+$/, "");
  return path === normalized || path.startsWith(`${normalized}/`);
}

/**
 * @cc [label:product] scope-git-absence
 * reporoot returns null only when git answers that the path lies outside every work tree ("not a git repository",
 * or "this operation must be run in a work tree" for a bare repository or a path inside a .git directory), or when
 * the directory or the git binary is missing; any other git failure throws. capturebaseline also treats a
 * repository without a first commit as no git and reports every other failure as `error` while keeping git mode.
 */
export function reporoot(cwd = ".") {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]).trim() || null;
  } catch (error) {
    // LC_ALL=C in git() keeps these messages untranslated; a missing directory or git binary is ENOENT.
    const outside =
      /^fatal: (?:not a git repository|this operation must be run in a work tree)/m.test(
        String(error?.stderr ?? ""),
      );
    if (outside || String(error?.code ?? "").toLowerCase() === "enoent") return null;
    throw error;
  }
}

/** @returns {{ sha: string | null, dirty: Set<string>, snapshots: object, repo_root: string | null, error: string | null }} */
export function capturebaseline(cwd, request_id) {
  const none = { sha: null, dirty: new Set(), snapshots: {}, repo_root: null, error: null };
  let repo_root = null;
  let sha = null;
  try {
    repo_root = reporoot(cwd);
    if (!repo_root) return none;
    try {
      sha = git(repo_root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).trim();
    } catch (error) {
      // `--quiet` reports an unborn HEAD as exit status 1 with no message; every other failure exits 128.
      if (error?.status === 1) return none;
      throw error;
    }
    const fields = git(repo_root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]).split("\0");
    const dirty = new Set();
    const snapshots = {};
    const store = blob_store(repo_root, request_id);
    const record = (path, untracked) => {
      const snap = snapshot(repo_root, path, untracked);
      if (snap.content !== null) put_blob(store, snap.hash, snap.content);
      snapshots[path] = stored(snap);
    };
    for (let i = 0; i < fields.length - 1; i++) {
      const field = fields[i];
      if (field.length < 4) continue;
      if (dirty.size >= max_baseline_paths)
        throw new Error(
          `more than ${max_baseline_paths} dirty paths; gitignore generated or scratch trees`,
        );
      const status = field.slice(0, 2);
      const path = field.slice(3);
      dirty.add(path);
      record(path, status === "??");
      if (/[rc]/i.test(status) && fields[i + 1]) {
        const old_path = fields[++i];
        dirty.add(old_path);
        record(old_path, false);
      }
    }
    return { sha, dirty, snapshots, repo_root, error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      sha,
      dirty: new Set(),
      snapshots: {},
      repo_root,
      error: `request baseline unavailable: ${detail}`,
    };
  }
}

/**
 * @typedef {{ path: string, type: string, staged: boolean, unstaged: boolean, old_path: string | null,
 *   old_mode: string | null, new_mode: string | null, binary: boolean, submodule: boolean }} ScopeFile
 * @typedef {{ version: number, kind: string, repo_root: string, resolved: object, folder: string | null,
 *   files: ScopeFile[], added: Record<string, Array<{ line: number, text: string }>>, digest: string }} Scope
 */
/** @returns {Scope} */
export function resolvescope(options) {
  if (!isRecord(options) || !scope_kinds.has(options.kind)) throw new Error("unknown gate scope");
  const cwd = options.cwd || ".";
  const repo_root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const { args, resolved } = diff_args(options, repo_root);
  const records = new Map();
  const added = new Map();
  const excluded = options.baseline_dirty || new Set();
  collect_diff(repo_root, args, options.folder, records, added);
  if (options.kind === "request" || options.kind === "uncommitted") {
    mark_worktree_flags(repo_root, options.folder, records);
    collect_untracked(repo_root, options.folder, records, added, excluded);
  }
  const snapshots = options.baseline_snapshots || {};
  let store = null;
  for (const path of excluded) {
    const observed = records.get(path);
    records.delete(path);
    added.delete(path);
    const before = snapshots[path];
    if (!before || !matches_folder(path, options.folder)) continue;
    const after = snapshot(repo_root, path, before.untracked);
    if (before.exists === after.exists && before.hash === after.hash) continue;
    if (before.large || (after.exists && after.content === null && !after.binary))
      throw new Error(`baseline-dirty text file is too large to adjudicate: ${path}`);
    records.set(path, {
      path,
      type: !after.exists
        ? "deleted"
        : !before.exists
          ? "added"
          : before.untracked
            ? "untracked"
            : "modified",
      staged: observed?.staged ?? false,
      unstaged: observed?.unstaged ?? true,
      old_path: observed?.old_path ?? null,
      old_mode: observed?.old_mode ?? null,
      new_mode: observed?.new_mode ?? null,
      binary: after.binary,
      submodule: observed?.submodule ?? false,
    });
    if (!after.exists || after.content === null) continue;
    const before_content =
      before.exists && !before.binary
        ? get_blob((store ??= blob_store(repo_root, options.request_id)), before.hash)
        : null;
    const additions =
      before_content !== null
        ? diffByLineSet(path, before_content, after.content)
        : contentToAdded(path, after.content);
    for (const [key, lines] of additions) added.set(key, lines);
  }
  const files = [...records.values()].sort((left, right) => left.path.localeCompare(right.path));
  const additions = Object.fromEntries(
    [...added.entries()]
      .filter(([path]) => records.has(path))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  const identity = {
    version: 1,
    kind: options.kind,
    repo_root,
    resolved,
    folder: options.folder || null,
    files,
    added: additions,
  };
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return freeze({ ...identity, digest });
}

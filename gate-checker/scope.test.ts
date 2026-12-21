import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { isUnknown, type Unknown } from "./contract.ts";
import { createScope } from "./scope.ts";

const requestId = "00000000-0000-4000-8000-000000000001";
const incomplete: Unknown = {
  state: "unknown",
  reason: "the restored request lacks complete adjudication evidence; start a fresh request",
};
let root = "";
let repo = "";
let unborn = "";
let plain = "";
beforeEach(() => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: process.env, stdio: "ignore" });
  root = realpathSync(workspace);
  // git stops its upward search at the workspace, so nothing above it can make `plain` look like a work tree.
  process.env.GIT_CEILING_DIRECTORIES = root;
  repo = join(root, "repo");
  unborn = join(root, "unborn");
  plain = join(root, "plain");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(unborn);
  mkdirSync(plain);
  git(unborn, "init", "-q");
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "src", "tool.ts"), "one\ntwo\nthree\nfour\nfive\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial");
});

/** the value a scope call returned; a null or unknown result fails the test with its reason. */
function known<T>(value: T | Unknown | null): T {
  if (value === null || isUnknown(value))
    throw new Error(`expected a value: ${JSON.stringify(value)}`);
  return value;
}

test("a request scope leaves baseline dirt out until it changes, then admits only lines added after the baseline", () => {
  appendFileSync(join(repo, "a.txt"), "before\n");
  const scope = createScope();
  expect(known(scope.bind([repo], requestId)).baseline_dirty).toEqual(["a.txt"]);
  expect([...known(scope.changes(repo)).files]).toEqual([]);
  appendFileSync(join(repo, "a.txt"), "after\n");
  writeFileSync(join(repo, "b.txt"), "new");
  const changes = known(scope.changes(repo));
  expect(changes.scope?.files.map(({ path, type }) => [path, type])).toEqual([
    ["a.txt", "modified"],
    ["b.txt", "untracked"],
  ]);
  expect(changes.scope?.added).toEqual({
    "a.txt": [{ line: 3, text: "after" }],
    "b.txt": [{ line: 1, text: "new" }],
  });
});

test("a committed file's additions keep their new-file line numbers and its removed lines add nothing", () => {
  const scope = createScope();
  known(scope.bind([repo], requestId));
  writeFileSync(join(repo, "src", "tool.ts"), "zero\none\nthree\nfour\nfive\nsix\n");
  expect(Object.fromEntries(known(scope.changes(repo)).added)).toEqual({
    "src/tool.ts": [
      { line: 1, text: "zero" },
      { line: 6, text: "six" },
    ],
  });
});

test("a path outside every work tree, a missing directory and a repository without a first commit bind as no git", () => {
  const scope = createScope();
  expect(scope.bind([plain, join(root, "missing"), unborn], requestId)).toBeNull();
  expect(scope.saved()).toBeNull();
  const changes = known(scope.changes(plain));
  expect([changes.git, changes.root, [...changes.files], changes.scope]).toEqual([
    false,
    plain,
    [],
    null,
  ]);
  // a later tool call that points into a work tree still binds the same request.
  expect(scope.bind([repo], requestId)).toEqual({
    repo_root: repo,
    baseline_sha: expect.stringMatching(/^[0-9a-f]{40}$/),
    baseline_dirty: [],
    baseline_snapshots_hash: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
  });
});

test("a baseline that cannot be captured keeps the request in git mode with its changes unknown", () => {
  const scope = createScope();
  const reason = "request baseline unavailable: invalid request ID for baseline blob store";
  expect(scope.bind([repo], "not-a-request-id")).toMatchObject({
    repo_root: repo,
    baseline_sha: expect.stringMatching(/^[0-9a-f]{40}$/),
  });
  expect(scope.saved()).toMatchObject({
    repo_root: repo,
    baseline_dirty: [],
    baseline_snapshots_hash: null,
  });
  expect(scope.changes(repo)).toEqual({ state: "unknown", reason: `Error: ${reason}` });
  expect(scope.bind([repo], "not-a-request-id")).toBeNull();
});

test("a failed baseline blob write still returns the repository binding", () => {
  writeFileSync(join(repo, ".git", "omp-gates"), "not a directory");
  const scope = createScope();
  expect(scope.bind([repo], requestId)).toMatchObject({
    repo_root: repo,
    baseline_sha: expect.stringMatching(/^[0-9a-f]{40}$/),
  });
  expect(scope.changes(repo)).toMatchObject({
    state: "unknown",
    reason: expect.stringMatching(/^Error: Error: ENOTDIR/),
  });
});

test("bind returns nothing while the request is bound, and reset forgets the binding", () => {
  const scope = createScope();
  const saved = known(scope.bind([repo], requestId));
  expect(scope.bind([repo], requestId)).toBeNull();
  scope.reset();
  expect(scope.saved()).toBeNull();
  expect(scope.bind([repo], requestId)).toEqual(saved);
});

test("a request's baseline blobs restore only for that request, unreadable first touches stay failed, and discard deletes the blobs", () => {
  appendFileSync(join(repo, "a.txt"), "before\n");
  const saved = known(createScope().bind([repo], requestId));
  // the store the user guide documents: <git common dir>/omp-gates/blobs/<request id>/<content hash>.
  const store = join(repo, ".git", "omp-gates", "blobs", requestId);
  writeFileSync(join(store, "not-a-hash"), JSON.stringify({}));
  writeFileSync(join(store, "e".repeat(64)), "{");
  const restored = createScope();
  expect(restored.restore(saved, requestId, [])).toBeUndefined();
  expect(restored.saved()).toEqual(saved);
  appendFileSync(join(repo, "a.txt"), "after\n");
  expect(known(restored.changes(repo)).added.get("a.txt")).toEqual([{ line: 3, text: "after" }]);
  expect([
    createScope().restore(saved, "00000000-0000-4000-8000-000000000002", []),
    createScope().restore({ ...saved, baseline_snapshots_hash: "0".repeat(64) }, requestId, []),
    createScope().restore({ ...saved, baseline_snapshots_hash: "not-a-hash" }, requestId, []),
    createScope().restore({ ...saved, baseline_snapshots_hash: "e".repeat(64) }, requestId, []),
    createScope().restore({ ...saved, baseline_sha: null }, requestId, []),
  ]).toEqual([incomplete, incomplete, incomplete, incomplete, incomplete]);
  expect(createScope().restore(saved, "not-a-request-id", [])).toEqual({
    state: "unknown",
    reason:
      "the restored request baseline could not be read: Error: invalid request ID for baseline blob store",
  });
  const failed = createScope();
  failed.restore(saved, requestId, [{ path: "notes.txt", error: "Error: EACCES" }]);
  expect(failed.changes(repo)).toEqual({
    state: "unknown",
    reason: "Error: first-touch snapshot for notes.txt was unreadable: Error: EACCES",
  });
  restored.discard(repo, requestId);
  expect(createScope().restore(saved, requestId, [])).toEqual(incomplete);
});

test("first-touched files count their additions without git: a missing or oversized file whole, an existing one by new lines", () => {
  writeFileSync(join(plain, "empty.txt"), "");
  writeFileSync(join(plain, "order.txt"), "first\nsecond");
  writeFileSync(join(plain, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
  mkdirSync(join(plain, "folder"));
  const scope = createScope();
  expect(scope.bind([plain], requestId)).toBeNull();
  for (const name of ["empty.txt", "order.txt", "large.txt", "new.txt", "folder"])
    scope.touch(join(plain, name), plain);
  writeFileSync(join(plain, "empty.txt"), "a\n");
  writeFileSync(join(plain, "order.txt"), "second\nfirst\nsecond");
  writeFileSync(join(plain, "large.txt"), "small\n");
  writeFileSync(join(plain, "new.txt"), "a\n");
  const changes = known(scope.changes(plain));
  expect([...changes.files]).toEqual(["empty.txt", "order.txt", "large.txt", "new.txt"]);
  expect(Object.fromEntries(changes.added)).toEqual({
    "empty.txt": [{ line: 1, text: "a" }],
    "order.txt": [{ line: 3, text: "second" }],
    "large.txt": [
      { line: 1, text: "small" },
      { line: 2, text: "" },
    ],
    "new.txt": [
      { line: 1, text: "a" },
      { line: 2, text: "" },
    ],
  });
});

test("an unreadable first touch returns the key the journal records and leaves the changes unknown", () => {
  symlinkSync("loop", join(plain, "loop"));
  const scope = createScope();
  expect(scope.bind([plain], requestId)).toBeNull();
  expect(scope.touch(join(plain, "loop"), plain)).toMatchObject({
    state: "unknown",
    key: "loop",
    reason: expect.stringContaining("ELOOP"),
  });
  expect(scope.changes(plain)).toMatchObject({
    state: "unknown",
    reason: expect.stringContaining("Error: first-touch snapshot for loop was unreadable: "),
  });
});

test("without git only first-touched paths are judged; with git every claim is", () => {
  writeFileSync(join(plain, "notes.txt"), "keep\n");
  const loose = createScope();
  expect(loose.bind([plain], requestId)).toBeNull();
  loose.touch(join(plain, "notes.txt"), plain);
  loose.touch("new.txt", plain);
  writeFileSync(join(plain, "new.txt"), "a\n");
  const changes = known(loose.changes(plain));
  expect(
    ["./new.txt", "notes.txt", "other.txt"].map((claim) => [
      changes.has(claim),
      changes.judges(claim),
    ]),
  ).toEqual([
    [true, true],
    [false, true],
    [false, false],
  ]);
  const bound = createScope();
  known(bound.bind([repo], requestId));
  expect(known(bound.changes(repo)).judges("other.txt")).toBe(true);
});

test("a claim matches the diff from the repository root, the tool cwd or an absolute path", () => {
  const scope = createScope();
  known(scope.bind([repo], requestId));
  writeFileSync(join(repo, "src", "tool.ts"), "changed\n");
  const toolCwd = join(repo, "src");
  const changes = known(scope.changes(toolCwd));
  expect(
    [
      "./src/tool.ts",
      "tool.ts",
      join(toolCwd, "tool.ts"),
      join(root, "other", "tool.ts"),
      "other.ts",
    ].map((claim) => changes.has(claim)),
  ).toEqual([true, true, true, false, false]);
});

test("a bound request first-touches only paths outside its repository and names them absolutely, so a same-named file inside stays separate", () => {
  const scope = createScope();
  known(scope.bind([repo], requestId));
  mkdirSync(join(root, "repo-other"));
  const sibling = join(root, "repo-other", "tool.ts");
  const namesake = join(root, "c.txt");
  for (const path of [join(repo, "c.txt"), sibling, namesake]) scope.touch(path, root);
  writeFileSync(join(repo, "c.txt"), "inside");
  writeFileSync(sibling, "sibling");
  writeFileSync(namesake, "outside");
  const changes = known(scope.changes(root));
  expect([...changes.files]).toEqual(["c.txt", sibling, namesake]);
  expect(Object.fromEntries(changes.added)).toEqual({
    "c.txt": [{ line: 1, text: "inside" }],
    [sibling]: [{ line: 1, text: "sibling" }],
    [namesake]: [{ line: 1, text: "outside" }],
  });
  expect(changes.has("repo-other/tool.ts")).toBe(true);
  expect(changes.has(sibling)).toBe(true);
  expect(changes.has("repo-other/absent.ts")).toBe(false);
});

test("candidates list the declared cwd, the written paths and the session cwd, each at its nearest existing directory", () => {
  const session = join(root, "session");
  mkdirSync(join(session, "sub"), { recursive: true });
  const input = {
    cwd: "sub",
    path: join(repo, "src", "new.ts"),
    paths: ["missing/file.ts", join(repo, "a.txt")],
  };
  expect(createScope().candidates(input, session)).toEqual([
    join(session, "sub"),
    join(repo, "src"),
    repo,
    session,
  ]);
});

test("a fingerprint holds while the bound tree is unchanged and never matches a tree it cannot read", () => {
  const scope = createScope();
  known(scope.bind([repo], requestId));
  writeFileSync(join(repo, "a.txt"), "two\n");
  const unchanged = scope.fingerprint(repo);
  expect(unchanged).toEqual({ key: expect.not.stringMatching(/^unknown:/), error: null });
  expect(scope.fingerprint(repo)).toEqual(unchanged);
  // git records the executable bit, so a mode-only change to an edited file changes the key.
  chmodSync(join(repo, "a.txt"), 0o755);
  const executable = scope.fingerprint(repo).key;
  expect(executable).not.toBe(unchanged.key);
  writeFileSync(join(repo, "a.txt"), "three\n");
  expect(scope.fingerprint(repo).key).not.toBe(executable);
  expect(scope.fingerprint(plain)).toMatchObject({
    key: expect.stringMatching(/^unknown:/),
    error: expect.any(String),
  });
  const outside = join(root, "outside.ts");
  scope.touch(outside, root);
  // larger than the snapshot reader takes, and changed without changing size.
  const large = "x".repeat(2 * 1024 * 1024 + 1);
  const keys = ["small", large, `${large.slice(1)}y`].map((content) => {
    writeFileSync(outside, content);
    return scope.fingerprint(repo);
  });
  expect(keys.map(({ error }) => error)).toEqual([null, null, null]);
  expect(new Set(keys.map(({ key }) => key)).size).toBe(3);
  const loose = createScope();
  expect(loose.bind([plain], requestId)).toBeNull();
  expect(loose.fingerprint(plain).key).not.toBe(loose.fingerprint(plain).key);
  loose.touch("notes.txt", plain);
  expect(loose.fingerprint(plain).key).toBe(loose.fingerprint(plain).key);
});

describe("with core.fileMode off", () => {
  beforeEach(() => {
    const fileModeOff = ["config", "core.fileMode", "false"];
    execFileSync("git", fileModeOff, { cwd: repo, env: process.env, stdio: "ignore" });
  });

  test("a fingerprint ignores the executable bit of tracked and untracked files, as git does", () => {
    const scope = createScope();
    known(scope.bind([repo], requestId));
    writeFileSync(join(repo, "a.txt"), "two\n");
    const edited = scope.fingerprint(repo).key;
    chmodSync(join(repo, "a.txt"), 0o755);
    expect(scope.fingerprint(repo).key).toBe(edited);
    writeFileSync(join(repo, "new.txt"), "new\n");
    const untracked = scope.fingerprint(repo).key;
    chmodSync(join(repo, "new.txt"), 0o755);
    expect(scope.fingerprint(repo).key).toBe(untracked);
  });
});

describe("after a bound request stages src/tool.ts moved to a file named src", () => {
  let scope = createScope();
  beforeEach(() => {
    scope = createScope();
    known(scope.bind([repo], requestId));
    renameSync(join(repo, "src", "tool.ts"), join(repo, "tool.tmp"));
    rmdirSync(join(repo, "src"));
    renameSync(join(repo, "tool.tmp"), join(repo, "src"));
    execFileSync("git", ["add", "-A"], { cwd: repo, env: process.env, stdio: "ignore" });
  });

  test("a fingerprint keeps the deleted path without reading under the file that replaced its directory", () => {
    const moved = scope.fingerprint(repo);
    expect(moved).toEqual({ key: expect.not.stringMatching(/^unknown:/), error: null });
    expect(scope.fingerprint(repo)).toEqual(moved);
  });
});

describe("with a symlink to a directory already dirty when the request binds", () => {
  let scope = createScope();
  beforeEach(() => {
    for (const directory of ["one", "two"]) {
      mkdirSync(join(repo, directory));
      writeFileSync(join(repo, directory, "x.txt"), `${directory}\n`);
    }
    symlinkSync("one", join(repo, "link"));
    scope = createScope();
    known(scope.bind([repo], requestId));
  });

  test("a fingerprint counts the link text, so retargeting the link changes the key", () => {
    const linked = scope.fingerprint(repo).key;
    expect(scope.fingerprint(repo).key).toBe(linked);
    unlinkSync(join(repo, "link"));
    symlinkSync("two", join(repo, "link"));
    expect(scope.fingerprint(repo).key).not.toBe(linked);
  });
});

test("audit resolves a root commit against the empty tree and honours a folder filter", () => {
  const scope = createScope();
  const commit = scope.audit({ kind: "commit", cwd: repo, commit: "HEAD" });
  expect([commit.files.map(({ path, type }) => [path, type]), commit.resolved.base]).toEqual([
    [
      ["a.txt", "added"],
      ["src/tool.ts", "added"],
    ],
    null,
  ]);
  const folder = scope.audit({ kind: "commit", cwd: repo, commit: "HEAD", folder: "src" });
  expect([folder.folder, folder.added]).toEqual([
    "src",
    {
      "src/tool.ts": ["one", "two", "three", "four", "five"].map((text, index) => ({
        line: index + 1,
        text,
      })),
    },
  ]);
});

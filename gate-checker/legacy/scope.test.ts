import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import {
  capturebaseline,
  getbaselineblob,
  putbaselineblob,
  removebaselineblobs,
  reporoot,
  resolvescope,
} from "./scope.js";

const requestId = "00000000-0000-4000-8000-000000000001";
let repo = "";
let unborn = "";
beforeEach(() => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: process.env, stdio: "ignore" });
  repo = join(workspace, "repo");
  unborn = join(workspace, "unborn");
  mkdirSync(repo);
  mkdirSync(unborn);
  git(unborn, "init", "-q");
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial");
  // scopes and baseline blobs live in the repository git resolves: this test's own, never the checkout.
  expect([reporoot(repo), reporoot(unborn)]).toEqual([
    join(realpathSync(workspace), "repo"),
    join(realpathSync(workspace), "unborn"),
  ]);
});

test("a request scope leaves baseline dirt out until it changes, then admits only lines added after the baseline", () => {
  appendFileSync(join(repo, "a.txt"), "before\n");
  const baseline = capturebaseline(repo, requestId);
  const options = {
    kind: "request",
    cwd: repo,
    request_id: requestId,
    baseline_sha: baseline.sha,
    baseline_dirty: baseline.dirty,
    baseline_snapshots: baseline.snapshots,
  };
  expect(resolvescope(options).files).toEqual([]);
  appendFileSync(join(repo, "a.txt"), "after\n");
  writeFileSync(join(repo, "b.txt"), "new");
  const scope = resolvescope(options);
  expect(scope.files.map(({ path, type }) => [path, type])).toEqual([
    ["a.txt", "modified"],
    ["b.txt", "untracked"],
  ]);
  expect(scope.added).toEqual({
    "a.txt": [{ line: 3, text: "after" }],
    "b.txt": [{ line: 1, text: "new" }],
  });
});

test("a path outside every work tree and a repository without a first commit both read as no git", () => {
  // git stops its upward search at the workspace, so nothing above it can make this path look like a work tree.
  process.env.GIT_CEILING_DIRECTORIES = realpathSync(workspace);
  const plain = join(workspace, "plain");
  mkdirSync(plain);
  expect(reporoot(plain)).toBeNull();
  expect(reporoot(join(workspace, "missing"))).toBeNull();
  expect(capturebaseline(unborn, requestId)).toEqual({
    sha: null,
    dirty: new Set(),
    snapshots: {},
    repo_root: null,
    error: null,
  });
});

test("a request's baseline blob reads back only for that request; a missing blob, a malformed hash or invalid JSON reads as null", () => {
  const snapshots = {
    "a.txt": { exists: true, hash: "f".repeat(64), binary: false, untracked: false, large: false },
  };
  const hash = putbaselineblob(repo, requestId, snapshots);
  // the store the user guide documents: <git common dir>/omp-gates/blobs/<request id>/<content hash>.
  const store = join(repo, ".git", "omp-gates", "blobs", requestId);
  writeFileSync(join(store, "not-a-hash"), JSON.stringify(snapshots));
  writeFileSync(join(store, "e".repeat(64)), "{");
  expect(getbaselineblob(repo, requestId, hash)).toEqual(snapshots);
  expect(getbaselineblob(repo, "00000000-0000-4000-8000-000000000002", hash)).toBeNull();
  expect(getbaselineblob(repo, requestId, "0".repeat(64))).toBeNull();
  expect(getbaselineblob(repo, requestId, "not-a-hash")).toBeNull();
  expect(getbaselineblob(repo, requestId, "e".repeat(64))).toBeNull();
  removebaselineblobs(repo, requestId);
  expect(getbaselineblob(repo, requestId, hash)).toBeNull();
});

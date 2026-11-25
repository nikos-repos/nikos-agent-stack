import { afterAll, test } from "bun:test";
import { deepStrictEqual, throws } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, setVerifyFor, verifyFor } from "./config.js";

const root = mkdtempSync(join(tmpdir(), "gates-config-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
gitEnv.GIT_CONFIG_GLOBAL = devNull;
gitEnv.GIT_CONFIG_NOSYSTEM = "1";
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
const commonDir = (cwd: string): string => resolve(cwd, git(cwd, "rev-parse", "--git-common-dir"));

test("linked worktrees use the same verifier and other repositories resolve independently", () => {
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  const other = join(root, "other");
  const unconfigured = join(root, "unconfigured");
  for (const cwd of [repo, other, unconfigured]) git(root, "init", "-q", cwd);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial");
  git(repo, "worktree", "add", "-q", "--detach", linked);
  const alias = join(root, "repo-alias");
  symlinkSync(repo, alias);

  const path = join(root, "resolution.json");
  writeFileSync(path, JSON.stringify({ verify: { [`${join(alias, ".git")}/.`]: "bun test", [commonDir(other)]: "pytest -q" } }));
  const config = loadConfig({}, path);
  deepStrictEqual([repo, linked, other, unconfigured].map((cwd) => verifyFor(config, commonDir(cwd))), [
    "bun test", "bun test", "pytest -q", null,
  ]);
  mkdirSync(join(repo, "child"));
  const nestedAlias = join(other, "alias");
  symlinkSync(join(repo, "child"), nestedAlias);
  writeFileSync(path, JSON.stringify({ verify: { [`${nestedAlias}/../.git`]: "bun test" } }));
  deepStrictEqual([repo, other].map((cwd) => verifyFor(loadConfig({}, path), commonDir(cwd))), ["bun test", null]);
  writeFileSync(path, JSON.stringify({ verify: { ".git": "only-a" } }));
  throws(() => loadConfig({}, path), /verify key "\.git" must be an absolute path/);
});

test("setting a repository verifier preserves the other entry in the file", () => {
  const first = join(root, "first", ".git");
  const second = join(root, "second", ".git");
  const path = join(root, "update.json");
  mkdirSync(first, { recursive: true });
  const alias = join(root, "first-alias");
  symlinkSync(join(root, "first"), alias);
  writeFileSync(path, JSON.stringify({ verify: { [`${join(alias, ".git")}/.`]: "bun test old", [second]: "pytest -q" } }));

  setVerifyFor(first, "bun test", {}, path);

  deepStrictEqual(loadConfig({}, path).verify, { [first]: "bun test", [second]: "pytest -q" });
  setVerifyFor(join(alias, ".git"), null, {}, path);
  deepStrictEqual(loadConfig({}, path).verify, { [second]: "pytest -q" });
  throws(() => setVerifyFor(".git", "bun test", {}, path), /commonDir must be an absolute path/);
});

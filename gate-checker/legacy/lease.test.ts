import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { acquirelease, identity, inspectlease, releaselease, releasestalelease } from "./lease.js";

// the lease is keyed by the worktree's git identity; every test works in its own repository.
let repo = "";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env: process.env, stdio: "ignore" });
beforeEach(() => {
  repo = join(workspace, "repo");
  mkdirSync(repo);
  git("init", "-q");
  // leases live under the common dir git resolves: it must be this test's repository.
  expect(identity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
});
afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

const start = new Date("2026-01-01T00:00:00Z").getTime();
const at = (offset: number) => setSystemTime(new Date(start + offset));
const holder = (name: string) => ({
  cwd: repo,
  owner_id: `owner-${name}`,
  request_id: `request-${name}`,
  session_id: `session-${name}`,
  session_file: join(workspace, `${name}.jsonl`),
  agent_id: null,
  tool_call_id: `call-${name}`,
  tool_name: "write",
  target: null,
  acquisition_wait_ms: 0,
});

describe("with a linked worktree of the same repository", () => {
  let linked = "";
  beforeEach(() => {
    linked = join(workspace, "linked");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    git("worktree", "add", "-q", linked);
    expect(identity(linked).common_dir).toBe(identity(repo).common_dir);
  });

  test("a held lease turns a second acquirer in its worktree away until released, while the linked worktree holds its own", async () => {
    const first = await acquirelease(holder("a"));
    const second = await acquirelease(holder("b"));
    const other = await acquirelease({ ...holder("c"), cwd: linked });
    expect(first.acquired).toBe(true);
    expect(second).toMatchObject({
      acquired: false,
      status: "held",
      timed_out: true,
      record: { tool_call_id: "call-a" },
    });
    expect(other).toMatchObject({ acquired: true, fence: 1 });
    expect(releaselease(first)).toBe(true);
    expect([inspectlease({ cwd: repo }).status, inspectlease({ cwd: linked }).status]).toEqual([
      "free",
      "held",
    ]);
  });
});

test("a contender waits out its acquisition window: it gets a lease released within it and times out at its 5 s default end", async () => {
  jest.useFakeTimers();
  const first = await acquirelease(holder("a"));
  const waiting = acquirelease({ ...holder("b"), acquisition_wait_ms: 5_000 });
  jest.advanceTimersByTime(4_000);
  expect(releaselease(first)).toBe(true);
  jest.advanceTimersByTime(100);
  expect(await waiting).toMatchObject({ acquired: true, tool_call_id: "call-b" });
  // a shorter default would settle before the last millisecond of the 5 s window.
  const timeout = acquirelease({ ...holder("c"), acquisition_wait_ms: undefined });
  let settled = false;
  void timeout.then(() => {
    settled = true;
  });
  jest.advanceTimersByTime(4_999);
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  expect(settled).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await timeout).toMatchObject({
    acquired: false,
    timed_out: true,
    waited_ms: 5_000,
    record: { tool_call_id: "call-b" },
  });
});

test("the next contender reclaims a lease 30 s after acquisition, and the stale holder cannot release its successor", async () => {
  at(0);
  const stale = await acquirelease(holder("a"));
  at(29_999);
  expect((await acquirelease(holder("b"))).acquired).toBe(false);
  at(30_000);
  const successor = await acquirelease(holder("b"));
  expect(successor).toMatchObject({ acquired: true, recovered: true, fence: 2 });
  expect(releaselease(stale)).toBe(false);
  expect(inspectlease({ cwd: repo }).record).toMatchObject({ tool_call_id: "call-b" });
});

test("a stale-only release refuses a heartbeat younger than 30 s and frees an older one", async () => {
  at(0);
  const lease = await acquirelease(holder("a"));
  at(29_999);
  expect(releasestalelease(lease)).toBe(false);
  expect(inspectlease({ cwd: repo })).toMatchObject({ status: "held", stale: false });
  at(30_000);
  expect(releasestalelease(lease)).toBe(true);
  expect(inspectlease({ cwd: repo }).status).toBe("free");
});

// a crashed initializer leaves only lease.init behind in the lease directory the status names.
const leftover = (pid: number) => {
  const directory = dirname(inspectlease({ cwd: repo }).data_path);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "lease.init"),
    `${JSON.stringify({ pid, claimed_at: start, token: "crashed" })}\n`,
  );
};

test("a dead initializer's leftover blocks acquisition for the 2 s grace, then the next contender reclaims it", async () => {
  leftover(2_147_483_647);
  at(1_999);
  expect(await acquirelease(holder("b"))).toMatchObject({
    acquired: false,
    status: "initializing",
  });
  at(2_000);
  expect(await acquirelease(holder("b"))).toMatchObject({ acquired: true, recovered: true });
});

test("a live initializer is never reclaimed by age", async () => {
  leftover(process.pid);
  at(60_000);
  expect(await acquirelease(holder("b"))).toMatchObject({
    acquired: false,
    status: "initializing",
  });
});

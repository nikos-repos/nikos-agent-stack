import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workspace } from "../test-workspace.ts";
import type { LeaseRecord, WorktreeLease } from "./contract.ts";
import { repoIdentity } from "./git.ts";
import { worktreeLease } from "./lease.ts";

// the lease is keyed by the worktree's git identity; every test works in its own repository.
let repo = "";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env: process.env, stdio: "ignore" });
beforeEach(() => {
  repo = join(workspace, "repo");
  mkdirSync(repo);
  git("init", "-q");
  // leases live under the common dir git resolves: it must be this test's repository.
  expect(repoIdentity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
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
  waitMs: 0,
});
// the lease an acquisition the test set up to succeed returned.
const held = (result: Awaited<ReturnType<WorktreeLease["acquire"]>>): LeaseRecord => {
  if (!result.acquired) throw new Error(`setup expected a lease, found it ${result.status}`);
  return result.record;
};

describe("with a linked worktree of the same repository", () => {
  let linked = "";
  beforeEach(() => {
    linked = join(workspace, "linked");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    git("worktree", "add", "-q", linked);
    expect(repoIdentity(linked).common_dir).toBe(repoIdentity(repo).common_dir);
  });

  test("a held lease turns a second acquirer in its worktree away until released, while the linked worktree holds its own", async () => {
    const first = await worktreeLease.acquire(holder("a"));
    const second = await worktreeLease.acquire(holder("b"));
    const other = await worktreeLease.acquire({ ...holder("c"), cwd: linked });
    expect(first.acquired).toBe(true);
    expect(second).toMatchObject({
      acquired: false,
      status: "held",
      record: { tool_call_id: "call-a" },
    });
    expect(other).toMatchObject({ acquired: true, record: { fence: 1 } });
    // both worktrees keep their lease under the one common dir they share.
    const leases = join(realpathSync(workspace), "repo", ".git", "omp-gates", "leases");
    expect(
      [repo, linked].map((cwd) => dirname(dirname(worktreeLease.inspect(cwd).data_path))),
    ).toEqual([leases, leases]);
    expect(worktreeLease.release(held(first))).toBe(true);
    expect([worktreeLease.inspect(repo).status, worktreeLease.inspect(linked).status]).toEqual([
      "free",
      "held",
    ]);
  });
});

test("a contender waits out its acquisition window: it gets a lease released within it and times out at its 5 s default end", async () => {
  jest.useFakeTimers();
  const first = held(await worktreeLease.acquire(holder("a")));
  const waiting = worktreeLease.acquire({ ...holder("b"), waitMs: 5_000 });
  jest.advanceTimersByTime(4_000);
  expect(worktreeLease.release(first)).toBe(true);
  jest.advanceTimersByTime(100);
  // a release leaves the fence where it was, so the next holder's is larger.
  expect(await waiting).toMatchObject({
    acquired: true,
    record: { tool_call_id: "call-b", fence: 2 },
  });
  // a shorter default would settle before the last millisecond of the 5 s window; a non-finite wait takes it.
  const timeout = worktreeLease.acquire({ ...holder("c"), waitMs: Number.NaN });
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
    waited_ms: 5_000,
    record: { tool_call_id: "call-b" },
  });
});

test("the next contender reclaims a lease 30 s after acquisition, and the stale holder cannot release its successor", async () => {
  at(0);
  const stale = held(await worktreeLease.acquire(holder("a")));
  at(29_999);
  expect((await worktreeLease.acquire(holder("b"))).acquired).toBe(false);
  at(30_000);
  const successor = await worktreeLease.acquire(holder("b"));
  expect(successor).toMatchObject({ acquired: true, recovered: true, record: { fence: 2 } });
  expect(worktreeLease.release(stale)).toBe(false);
  expect(worktreeLease.inspect(repo).record).toMatchObject({ tool_call_id: "call-b" });
});

test("a stale-only release refuses a heartbeat younger than 30 s and frees an older one", async () => {
  at(0);
  const lease = held(await worktreeLease.acquire(holder("a")));
  at(29_999);
  expect(worktreeLease.releaseStale(lease)).toBe(false);
  expect(worktreeLease.inspect(repo)).toMatchObject({ status: "held", stale: false });
  at(30_000);
  expect(worktreeLease.releaseStale(lease)).toBe(true);
  expect(worktreeLease.inspect(repo).status).toBe("free");
});

// a crashed initializer leaves only lease.init behind in the lease directory the status names.
const leftover = (pid: number) => {
  const directory = dirname(worktreeLease.inspect(repo).data_path);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "lease.init"),
    `${JSON.stringify({ pid, claimed_at: start, token: "crashed" })}\n`,
  );
};

test("a dead initializer's leftover blocks acquisition for the 2 s grace, then the next contender reclaims it", async () => {
  leftover(2_147_483_647);
  at(1_999);
  expect(await worktreeLease.acquire(holder("b"))).toMatchObject({
    acquired: false,
    status: "initializing",
    record: { token: "crashed" },
  });
  at(2_000);
  expect(await worktreeLease.acquire(holder("b"))).toMatchObject({
    acquired: true,
    recovered: true,
  });
});

test("a live initializer is never reclaimed by age", async () => {
  leftover(process.pid);
  at(60_000);
  expect(await worktreeLease.acquire(holder("b"))).toMatchObject({
    acquired: false,
    status: "initializing",
  });
});

test("an unreadable lease record is reported as found, and acquisition gives up on it without waiting", async () => {
  const directory = dirname(worktreeLease.inspect(repo).data_path);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "lease.json"), `${JSON.stringify({ schema: 1 })}\n`);
  expect(worktreeLease.inspect(repo)).toMatchObject({
    status: "malformed",
    record: { schema: 1 },
    reason: "lease record schema must be 2",
  });
  // under a frozen clock a wait could never end, so settling proves the acquisition did not wait.
  jest.useFakeTimers();
  expect(await worktreeLease.acquire({ ...holder("b"), waitMs: 5_000 })).toMatchObject({
    acquired: false,
    status: "malformed",
    record: { schema: 1 },
  });
});

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import type { Env, ToolCall } from "./contract.ts";
import { calls } from "./fixtures.ts";
import { repoIdentity } from "./git.ts";
import { worktreeLease } from "./lease.ts";
import { createMutationLease } from "./mutation-lease.ts";

let repo = "";
beforeEach(() => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env: process.env, stdio: "ignore" });
  repo = join(workspace, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.txt"), "one\n");
  git("init", "-q");
  // leases live under the common dir git resolves: this test's repository, never the checkout.
  expect(repoIdentity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
});
afterEach(() => jest.useRealTimers());

// one omp session's mutation lease over `repo`, with the gate and host reduced to what the lease calls.
function session(name: string, options: { file?: string; env?: Env } = {}) {
  const file = options.file ?? join(workspace, `${name}.jsonl`);
  const events: Array<[string, Record<string, unknown>]> = [];
  const notices: Array<{ message: string; level: string }> = [];
  const context = {
    cwd: repo,
    sessionManager: {
      getSessionId: () => `session-${name}`,
      getSessionFile: () => file,
    },
    ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
  } as unknown as ExtensionContext;
  const mutation = createMutationLease(
    {
      enabled: () => true,
      requestId: () => `request-${name}`,
      repoRoot: () => repo,
      record: (event, fields) => events.push([event, fields]),
    },
    worktreeLease,
    options.env ?? {},
  );
  return {
    events,
    notices,
    call: (call: ToolCall) => mutation.onToolCall(call, context),
    write: (id: string, path = "src/a.txt") =>
      mutation.onToolCall({ toolName: "write", toolCallId: id, input: { path } }, context),
    end: (id: string) => mutation.onToolEnd({ toolCallId: id, isError: false }),
    releaseAll: (reason: string) => mutation.releaseAll(reason),
    lease: (args: string) => mutation.command(args, context),
  };
}

test("one turn's write and destructive bash share one worktree lease, held until the last tool end", async () => {
  const gate = session("main");
  // a read-only bash call and a tool that writes nothing take no lease.
  expect([await gate.call(calls.listing), await gate.call(calls.ask)]).toEqual([null, null]);
  expect(worktreeLease.inspect(repo).status).toBe("free");
  expect(await gate.call(calls.write)).toBeNull();
  expect(await gate.call(calls.remove)).toBeNull();
  expect(worktreeLease.inspect(repo).status).toBe("held");
  gate.end("call-write");
  expect(worktreeLease.inspect(repo).status).toBe("held");
  gate.end("call-rm");
  expect(worktreeLease.inspect(repo).status).toBe("free");
  expect(gate.events.at(-1)).toEqual([
    "lease_released",
    expect.objectContaining({
      tool_call_id: "call-write",
      fence: 1,
      reason: "tool_result",
      released: true,
    }),
  ]);
});

test("a multi-file edit takes the lease for its path inside the repository even when its first path lies outside", async () => {
  const gate = session("main");
  const input = { paths: ["../outside.txt", "src/a.txt"] };
  expect(await gate.call({ toolName: "edit", toolCallId: "edit-1", input })).toBeNull();
  expect(worktreeLease.inspect(repo)).toMatchObject({
    status: "held",
    record: { tool_call_id: "edit-1", target: "src/a.txt" },
  });
});

// <A> is the session's checkout, <B> a folder outside it, <link> a link outside it that leads into it.
test.each<["free" | "held", string]>([
  ["free", "cd <B> && rm -rf y"],
  ["free", "cd '<B>'; rm -rf y"],
  ["free", 'cd "<B>"\nrm -rf y'],
  ["free", "cd ../outside && rm -rf y"],
  ["held", "rm -rf y"],
  ["held", "cd <B> && rm -rf <A>/y"],
  ["held", "cd <B>/missing && ls; rm -rf y"],
  ["held", "cd <B>/file; rm -rf y"],
  ["held", "cd <A>/src && rm -rf y"],
  ["held", "cd <link> && rm -rf y"],
  ["held", "cd <B>/.. && rm -rf repo/y"],
  ["held", "cd $B && rm -rf y"],
  ["held", "cd ~ && rm -rf y"],
  ["held", "cd <B> & rm -rf y"],
  ["held", "cd <B> || rm -rf y"],
  ["held", "cd <B> && rm -rf ~/y"],
  ["held", 'cd <B> && rm -rf "$HOME/y"'],
  ["held", "cd <B> && rm -rf ../repo/y"],
  ["held", "cd <B> && cd - && rm -rf y"],
  ["held", "cd <B> && git -C repo rm y"],
])("the session's checkout is %s after bash `%s`", async (status, template) => {
  const outside = join(workspace, "outside");
  const link = join(workspace, "link");
  mkdirSync(outside);
  writeFileSync(join(outside, "file"), "");
  symlinkSync(join(repo, "src"), link);
  const command = template
    .replaceAll("<A>", repo)
    .replaceAll("<B>", outside)
    .replaceAll("<link>", link);
  const gate = session("main");
  expect(
    await gate.call({ toolName: "bash", toolCallId: "bash-1", input: { command } }),
  ).toBeNull();
  expect(worktreeLease.inspect(repo).status).toBe(status);
});

test("a lease that arrives after its tool call ended is released at once", async () => {
  const blocker = await worktreeLease.acquire({
    cwd: repo,
    owner_id: "owner-x",
    request_id: "request-x",
    session_id: "session-x",
    session_file: join(workspace, "x.jsonl"),
    agent_id: null,
    tool_call_id: "call-x",
    tool_name: "write",
    target: null,
    waitMs: 0,
  });
  if (!blocker.acquired) throw new Error(`setup expected a lease, found it ${blocker.status}`);
  const gate = session("main");
  jest.useFakeTimers();
  // the write's first attempt meets the blocker and waits; its tool end arrives before the lease does.
  const call = gate.write("write-1");
  gate.end("write-1");
  expect(worktreeLease.release(blocker.record)).toBe(true);
  jest.advanceTimersByTime(100);
  expect(await call).toBeNull();
  expect(worktreeLease.inspect(repo).status).toBe("free");
});

test("a lease that arrives after its session generation changes is released at once", async () => {
  const blocker = await worktreeLease.acquire({
    cwd: repo,
    owner_id: "owner-x",
    request_id: "request-x",
    session_id: "session-x",
    session_file: join(workspace, "x.jsonl"),
    agent_id: null,
    tool_call_id: "call-x",
    tool_name: "write",
    target: null,
    waitMs: 0,
  });
  if (!blocker.acquired) throw new Error(`setup expected a lease, found it ${blocker.status}`);
  const gate = session("main");
  jest.useFakeTimers();
  const call = gate.write("write-1");
  expect(gate.events).toContainEqual([
    "lease_wait_started",
    expect.objectContaining({ tool_call_id: "write-1" }),
  ]);
  gate.releaseAll("session_changed");
  expect(worktreeLease.release(blocker.record)).toBe(true);
  jest.advanceTimersByTime(100);
  expect(await call).toBeNull();
  expect(worktreeLease.inspect(repo).status).toBe("free");
  expect(gate.events).toContainEqual([
    "lease_released",
    expect.objectContaining({
      tool_call_id: "write-1",
      reason: "generation_changed",
      released: true,
    }),
  ]);
  await gate.lease("status");
  expect(gate.notices.at(-1)?.message).toContain("owned active operations: 0");
});

test("a call's session id is retained in conflicts and timed-out waits are recorded", async () => {
  const env = { OMP_GATE_MUTATION_LEASE_WAIT_MS: "0" };
  const holder = session("holder", { env });
  const other = session("other", { env });
  await holder.call({
    toolName: "write",
    toolCallId: "holder-write",
    input: { path: "src/a.txt" },
    sessionId: "call-session",
  });
  expect(worktreeLease.inspect(repo)).toMatchObject({
    status: "held",
    record: { session_id: "call-session" },
  });
  const reason = await other.write("other-write");
  expect(reason).toContain("session: call-session");
  expect(reason).toContain("tool call: holder-write");
  expect(other.events).toContainEqual([
    "lease_wait_timed_out",
    expect.objectContaining({ tool_call_id: "other-write" }),
  ]);
});

test("a child session proceeds immediately under its parent's lease without waiting", async () => {
  const sessions = join(workspace, "sessions");
  mkdirSync(join(sessions, "parent"), { recursive: true });
  writeFileSync(join(sessions, "parent.jsonl"), "");
  writeFileSync(join(sessions, "parent/child.jsonl"), "");
  const parent = session("parent", { file: join(sessions, "parent.jsonl") });
  const child = session("child", { file: join(sessions, "parent/child.jsonl") });
  await parent.write("parent-write");
  jest.useFakeTimers();
  const childCall = child.write("child-write");
  const waitStarted = child.events.some(
    ([event, fields]) => event === "lease_wait_started" && fields.tool_call_id === "child-write",
  );
  const timerCount = jest.getTimerCount();
  if (waitStarted || timerCount > 0) {
    parent.end("parent-write");
    jest.advanceTimersByTime(100);
  }
  expect(await childCall).toBeNull();
  child.end("child-write");
  expect(child.events).not.toContainEqual([
    "lease_wait_started",
    expect.objectContaining({ tool_call_id: "child-write" }),
  ]);
  expect(timerCount).toBe(0);
  expect(worktreeLease.inspect(repo)).toMatchObject({
    status: "held",
    record: { tool_call_id: "parent-write" },
  });
  parent.end("parent-write");
  expect(worktreeLease.inspect(repo).status).toBe("free");
});

test("/gates lease off refuses while this session's operation is active, then stops leasing once it ends", async () => {
  const gate = session("main");
  await gate.write("write-1");
  await gate.lease("off");
  expect(gate.notices.at(-1)).toEqual({
    message: "cannot disable mutation lease while an operation is active",
    level: "error",
  });
  gate.end("write-1");
  await gate.lease("off");
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringMatching(/^mutation lease enabled: off\n/),
    level: "info",
  });
  expect(await gate.write("write-2")).toBeNull();
  expect(worktreeLease.inspect(repo).status).toBe("free");
});

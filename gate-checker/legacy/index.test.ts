import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
// the zod omp hands extensions as pi.zod.
import * as zod from "@oh-my-pi/omptype/zod";
import { installQuestionnaireStop } from "../../ask-questionnaire/stop-decision.ts";
import { installOmnipotenceStop } from "../../omnipotence/legacy/stop-decision.ts";
import { workspace } from "../../test-workspace.ts";
import gateChecker from "./index.ts";
import { acquirelease, identity, inspectlease, releaselease } from "./lease.js";
import { ruleHashes } from "./replay.js";

// kept out of this file's own added lines, where the gate would flag it.
const marker = ["TO", "DO: implement"].join("");
let repo = "";
beforeEach(() => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env: process.env, stdio: "ignore" });
  repo = join(workspace, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.txt"), "one\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  // leases and baseline blobs live under the common dir git resolves: this test's repository, never the checkout.
  expect(identity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
  // the developer's shell must not pick the level or a complexity command.
  delete process.env.OMP_GATES_LEVEL;
  delete process.env.OMP_COMPLEXITY_CMD;
  // the installed home-path rule the gate requires before it judges added lines.
  const rules = join(String(process.env.PI_CODING_AGENT_DIR), "rules");
  mkdirSync(rules, { recursive: true });
  writeFileSync(
    join(rules, "no-absolute-home-path.md"),
    '---\ncondition:\n  - "^/nonexistent-home/"\n---\n',
  );
});
afterEach(() => jest.useRealTimers());

const configure = (level: string, verify?: string) =>
  writeFileSync(
    String(process.env.OMP_GATE_CONFIG),
    JSON.stringify({ level, verify: verify ? { [join(realpathSync(repo), ".git")]: verify } : {} }),
  );
// current replay records for the named rules only, so their families, graded block, do block. read when a session starts.
const prove = (...rules: string[]) => {
  const replay = String(process.env.OMP_GATE_REPLAY);
  const hashes = ruleHashes();
  mkdirSync(replay, { recursive: true });
  writeFileSync(
    join(replay, "records.json"),
    JSON.stringify(
      rules.map((rule) => ({
        rule,
        ruleHash: hashes.get(rule),
        at: "2026-01-01T00:00:00Z",
        caught: 1,
      })),
    ),
  );
};

type Hook = (event: unknown, context: ExtensionContext) => unknown;
type Command = (args: string, context: ExtensionContext) => Promise<void>;
// one omp session hosting the extension, with the host API reduced to what the gate calls.
function session(name: string, { file = join(workspace, `${name}.jsonl`), cwd = repo } = {}) {
  const hooks: Record<string, Hook> = {};
  const commands: Record<string, Command> = {};
  const host = {
    branch: [] as unknown[],
    notices: [] as Array<{ message: string; level: string }>,
    journal: [] as Array<Record<string, unknown>>,
  };
  const context = {
    cwd,
    sessionManager: {
      getBranch: () => host.branch,
      getSessionId: () => `session-${name}`,
      getSessionFile: () => file,
    },
    ui: {
      notify: (message: string, level: string) => host.notices.push({ message, level }),
      setStatus: () => undefined,
    },
  } as unknown as ExtensionContext;
  gateChecker({
    zod,
    logger: { warn: () => undefined },
    on: (event: string, hook: Hook) => {
      hooks[event] = hook;
    },
    registerCommand: (command: string, { handler }: { handler: Command }) => {
      commands[command] = handler;
    },
    registerTool: () => undefined,
    events: { on: () => () => undefined },
    appendEntry: (type: string, data: Record<string, unknown>) => {
      if (type === "omp.gate-checker.journal") host.journal.push(data);
    },
  } as unknown as ExtensionAPI);
  // what the host reads back from a hook: a stop decision, a tool-call block, a system prompt or tool-result content.
  type HookResult = {
    continue?: boolean;
    additionalContext?: string;
    block?: boolean;
    reason?: string;
    systemPrompt?: string[];
    content?: unknown[];
  };
  const fire = async (event: string, payload: unknown = {}, at = context) =>
    (await hooks[event](payload, at)) as HookResult | undefined;
  return {
    notices: host.notices,
    journal: host.journal,
    host,
    context,
    fire,
    gates: (args: string) => commands.gates(args, context),
    async start() {
      await fire("session_start");
      await fire("agent_start");
    },
    stop(text: string) {
      host.branch = [{ type: "message", message: { role: "assistant", content: text } }];
      return fire("session_stop");
    },
    write: (id: string, path = "src/a.txt") =>
      fire("tool_call", { toolName: "write", toolCallId: id, input: { path } }),
    end: (id: string) => fire("tool_execution_end", { toolCallId: id, isError: false }),
  };
}

// the plain command starts touch, which leaves ../started, then fails on a missing directory; a shell could
// run the other two, so they must be refused before any program starts.
test.each([
  ["touch ../started missing/file", true],
  ["touch ../started || true", false],
  ["cd .. && touch started", false],
])(
  "a med stop after a change continues with verify_command_failed and test_claim_unverified for %p (started: %p)",
  async (command, started) => {
    prove(
      "verify_command_failed",
      "no_verify_command",
      "claimed_edit_not_in_diff",
      "test_claim_unverified",
    );
    configure("med", command);
    const gate = session("main");
    await gate.start();
    writeFileSync(join(repo, "src/a.txt"), "two\n");
    const decision = await gate.stop("tests passed");
    expect(decision?.continue).toBe(true);
    expect(decision?.additionalContext).toContain("verify_command_failed");
    expect(decision?.additionalContext).toContain("test_claim_unverified");
    expect(existsSync(join(workspace, "started"))).toBe(started);
  },
);

test("a med stop after a change releases as passed when the verify command passes in the bound repository root", async () => {
  // the session works in src/, so `ls src/a.txt` succeeds only where the gate bound the request: the repository root.
  const gate = session("main", { cwd: join(repo, "src") });
  await gate.gates("verify ls src/a.txt");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  expect(await gate.stop("updated the file; tests passed")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({ kind: "terminal", outcome: "passed" });
});

test("an added forbidden marker forces a continuation, and the identical result after it is released as a stalemate", async () => {
  prove("unfinished_code_marker", "hardcoded_home_path");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/b.ts"), `// ${marker}\n`);
  expect(await gate.stop("added the stub")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("unfinished_code_marker"),
  });
  expect(await gate.stop("added the stub")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({
    kind: "terminal",
    outcome: "released_with_failures",
    release_reason: "stalemate",
  });
});

test("a fourth blocking stop in a row is released at the continuation cap of three", async () => {
  prove("unfinished_code_marker", "hardcoded_home_path");
  const gate = session("main");
  await gate.start();
  const decisions: unknown[] = [];
  for (const attempt of [1, 2, 3, 4]) {
    // a new marker line each time, so no stop repeats the previous result.
    writeFileSync(join(repo, "src/b.ts"), `// ${marker} ${attempt}\n`, { flag: "a" });
    decisions.push(await gate.stop("added the stub"));
  }
  const blocked = expect.objectContaining({ continue: true });
  expect(decisions).toEqual([blocked, blocked, blocked, undefined]);
  expect(gate.journal.at(-1)).toMatchObject({
    kind: "terminal",
    outcome: "released_with_failures",
    release_reason: "continuation_cap",
  });
});

test("a malformed gate journal on resume forces gate_state_unrecoverable at the next stop", async () => {
  prove("gate_state_unrecoverable", "repo_state_unreadable");
  const gate = session("main");
  gate.host.branch = [
    { type: "custom", customType: "omp.gate-checker.journal", data: { invalid: true } },
  ];
  await gate.fire("session_start");
  expect(await gate.stop("done")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("gate_state_unrecoverable"),
  });
});

test("the questionnaire stop decision wins over omnipotence's when the gate has nothing to stop", async () => {
  configure("off");
  const gate = session("main");
  const releases = [
    installOmnipotenceStop("session-main", () => ({
      continue: true,
      additionalContext: "omnipotence",
    })),
    installQuestionnaireStop("session-main", () => ({
      continue: true,
      additionalContext: "questionnaire",
    })),
  ];
  try {
    expect(await gate.stop("waiting")).toEqual({
      continue: true,
      additionalContext: "questionnaire",
    });
  } finally {
    for (const release of releases) release();
  }
});

test("a write that adds a forbidden marker gets an inline notice appended after the host's own result blocks", async () => {
  const gate = session("main");
  const image = { type: "image", data: "aGk=", mimeType: "image/png" };
  const result = await gate.fire("tool_result", {
    toolName: "write",
    toolCallId: "write-1",
    input: { path: "src/b.ts", content: `// ${marker}\n` },
    content: [image],
    isError: false,
  });
  expect(result).toEqual({
    content: [image, { type: "text", text: expect.stringContaining("src/b.ts") }],
  });
});

test("raw git commit through bash is blocked when the git-commit skill is installed, and other git commands run", async () => {
  const skill = join(String(process.env.PI_CODING_AGENT_DIR), "skills/git-commit");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: git-commit\n---\n");
  const gate = session("main");
  const bash = (command: string) =>
    gate.fire("tool_call", { toolName: "bash", toolCallId: command, input: { command } });
  expect(await bash("git commit -am msg")).toMatchObject({
    block: true,
    reason: expect.stringContaining("commit.draft"),
  });
  expect(await bash("git status")).toBeUndefined();
});

test("a sub agent's system prompt carries the changed-files contract and the main agent's does not", async () => {
  const gate = session("main");
  const sub = { ...gate.context, agent: { kind: "sub" } } as unknown as ExtensionContext;
  expect(await gate.fire("before_agent_start", { systemPrompt: ["base"] }, sub)).toEqual({
    systemPrompt: ["base", expect.stringContaining("<changed-files>")],
  });
  expect(await gate.fire("before_agent_start", { systemPrompt: ["base"] })).toBeUndefined();
});

test("/gates verify sets, shows and clears this repository's command", async () => {
  const gate = session("main");
  const source = `source: ${process.env.OMP_GATE_CONFIG}`;
  await gate.gates("verify  true --flag ");
  await gate.gates("verify");
  expect(gate.notices.at(-1)).toEqual({ message: `verify: true --flag\n${source}`, level: "info" });
  await gate.gates("verify off");
  await gate.gates("verify");
  expect(gate.notices.at(-1)).toEqual({
    message: `verify: no command set for this repository\n${source}`,
    level: "info",
  });
});

test("/gates verify refuses shell syntax and a cd program and saves nothing", async () => {
  const gate = session("main");
  await gate.gates("verify bun test && true");
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringContaining('"&&" needs a shell'),
    level: "error",
  });
  await gate.gates("verify cd ../other");
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringContaining('"cd" needs a shell'),
    level: "error",
  });
  await gate.gates("verify");
  expect(gate.notices.at(-1)?.message).toStartWith("verify: no command set for this repository");
});

test("/gates enable persists the level into a new session, and a bad level or subcommand answers with usage", async () => {
  const gate = session("main");
  await gate.gates("enable hi");
  const later = session("later");
  await later.gates("status");
  expect(later.notices.at(-1)?.message).toStartWith("gates: HI\n");
  await gate.gates("enable max");
  expect(gate.notices.at(-1)).toEqual({
    message: "usage: /gates enable lo|med|hi",
    level: "error",
  });
  await gate.gates("bogus");
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringMatching(/^usage: \/gates /),
    level: "error",
  });
});

test("one turn's write and destructive bash share one worktree lease, held until the last tool end", async () => {
  const gate = session("main");
  await gate.start();
  expect(await gate.write("write-1")).toBeUndefined();
  expect(
    await gate.fire("tool_call", {
      toolName: "bash",
      toolCallId: "bash-1",
      input: { command: "rm -f src/b.txt" },
    }),
  ).toBeUndefined();
  expect(inspectlease({ cwd: repo }).status).toBe("held");
  await gate.end("write-1");
  expect(inspectlease({ cwd: repo }).status).toBe("held");
  await gate.end("bash-1");
  expect(inspectlease({ cwd: repo }).status).toBe("free");
});

test("a multi-file edit takes the lease for its path inside the repository even when its first path lies outside", async () => {
  const gate = session("main");
  await gate.start();
  const patch = "[../outside.txt#1a2b]\nPUT 1:\n+x\n[src/a.txt#3c4d]\nPUT 1:\n+y\n";
  expect(
    await gate.fire("tool_call", {
      toolName: "edit",
      toolCallId: "edit-1",
      input: { input: patch },
    }),
  ).toBeUndefined();
  expect(inspectlease({ cwd: repo })).toMatchObject({
    status: "held",
    record: { tool_call_id: "edit-1", target: "src/a.txt" },
  });
});

test("a lease that arrives after its tool call ended is released at once", async () => {
  const blocker = await acquirelease({
    cwd: repo,
    owner_id: "owner-x",
    request_id: "request-x",
    session_id: "session-x",
    session_file: join(workspace, "x.jsonl"),
    agent_id: null,
    tool_call_id: "call-x",
    tool_name: "write",
    target: null,
  });
  const gate = session("main");
  await gate.start();
  jest.useFakeTimers();
  // the write's first attempt meets the blocker and waits; its tool end arrives before the lease does.
  const call = gate.write("write-1");
  await gate.end("write-1");
  expect(releaselease(blocker)).toBe(true);
  jest.advanceTimersByTime(100);
  expect(await call).toBeUndefined();
  expect(inspectlease({ cwd: repo }).status).toBe("free");
});

test("another session's write is blocked while the lease is held, and the reason names the holder's tool call", async () => {
  process.env.OMP_GATE_MUTATION_LEASE_WAIT_MS = "0";
  const holder = session("holder");
  const other = session("other");
  await holder.start();
  await other.start();
  await holder.write("holder-write");
  expect(await other.write("other-write")).toMatchObject({
    block: true,
    reason: expect.stringContaining("tool call: holder-write"),
  });
});

test("a child session proceeds under its parent session's lease and leaves it held", async () => {
  process.env.OMP_GATE_MUTATION_LEASE_WAIT_MS = "0";
  const sessions = join(workspace, "sessions");
  mkdirSync(join(sessions, "parent"), { recursive: true });
  writeFileSync(join(sessions, "parent.jsonl"), "");
  writeFileSync(join(sessions, "parent/child.jsonl"), "");
  const parent = session("parent", { file: join(sessions, "parent.jsonl") });
  const child = session("child", { file: join(sessions, "parent/child.jsonl") });
  await parent.start();
  await child.start();
  await parent.write("parent-write");
  expect(await child.write("child-write")).toBeUndefined();
  await child.end("child-write");
  expect(inspectlease({ cwd: repo })).toMatchObject({
    status: "held",
    record: { tool_call_id: "parent-write" },
  });
});

test("/gates lease off refuses while this session's operation is active, then stops leasing once it ends", async () => {
  const gate = session("main");
  await gate.start();
  await gate.write("write-1");
  await gate.gates("lease off");
  expect(gate.notices.at(-1)).toEqual({
    message: "cannot disable mutation lease while an operation is active",
    level: "error",
  });
  await gate.end("write-1");
  await gate.gates("lease off");
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringMatching(/^mutation lease enabled: off\n/),
    level: "info",
  });
  expect(await gate.write("write-2")).toBeUndefined();
  expect(inspectlease({ cwd: repo }).status).toBe("free");
});

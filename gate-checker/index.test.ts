import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import * as zod from "@oh-my-pi/omptype/zod";
import { installStop } from "../stop-slot.ts";
import { workspace } from "../test-workspace.ts";
import { calls, results } from "./fixtures.ts";
import { repoIdentity } from "./git.ts";
import gateChecker from "./index.ts";
import { createLedger } from "./ledger.ts";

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
  expect(repoIdentity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
  delete process.env.OMP_GATES_LEVEL;
  delete process.env.OMP_COMPLEXITY_CMD;
  const rules = join(String(process.env.PI_CODING_AGENT_DIR), "rules");
  mkdirSync(rules, { recursive: true });
  writeFileSync(
    join(rules, "no-absolute-home-path.md"),
    '---\ncondition:\n  - "^/nonexistent-home/"\n---\n',
  );
});

const configure = (level: string, verify?: string) =>
  writeFileSync(
    String(process.env.OMP_GATE_CONFIG),
    JSON.stringify({ level, verify: verify ? { [join(realpathSync(repo), ".git")]: verify } : {} }),
  );

type Hook = (event: unknown, context: ExtensionContext) => unknown;
type Command = (args: string, context: ExtensionContext) => Promise<void>;
// one omp session hosting the extension, with the host API reduced to what the gate calls.
function session(name: string, cwd = repo) {
  const file = join(workspace, `${name}.jsonl`);
  const hooks: Record<string, Hook> = {};
  const commands: Record<string, Command> = {};
  const host = {
    branch: [] as unknown[],
    notices: [] as Array<{ message: string; level: string }>,
    journal: [] as Array<Record<string, unknown>>,
    idle: true,
  };
  const context = {
    cwd,
    isIdle: () => host.idle,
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
  const fire = async (event: string, payload: unknown = {}, at = context) =>
    await hooks[event](payload, at);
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
    reportEdit(id: string, path: string) {
      const { toolName, toolCallId, input, text, isError } = results.task;
      return fire("tool_result", {
        toolName,
        toolCallId,
        input,
        content: text,
        details: { results: [{ id, output: `Modified \`${path}\`.` }] },
        isError,
      });
    },
  };
}

test("a med stop after a failed verify run forces a continuation with the command's output, and the unverified test claim warns", async () => {
  configure("med", "touch ../started missing/file");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  // "touch:" opens the subprocess's own error line; the echoed command reads "touch ../started".
  expect(await gate.stop("tests passed")).toEqual({
    continue: true,
    additionalContext: expect.stringMatching(
      /verify\/verify_command_failed[\s\S]*last output:\n\s+touch: /,
    ),
  });
  // The real replay catalog has no proof for the citation rules, so the claim only warns.
  expect(gate.notices.at(-1)).toEqual({
    message: "gate checker: 1 warning(s) — test_claim_unverified",
    level: "info",
  });
  expect(existsSync(join(workspace, "started"))).toBe(true);
});

test("a failed verify run from a test-success claim still settles in a turn that asked the user", async () => {
  configure("med", "touch ../started missing/file");
  const gate = session("main");
  await gate.start();
  await gate.fire("tool_call", calls.ask);
  expect(await gate.stop("tests passed")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("verify/verify_command_failed"),
  });
});

test("at lo, where verify cannot block, a failed claim verify in a turn that asked the user is skipped", async () => {
  configure("lo", "touch ../started missing/file");
  const gate = session("main");
  await gate.start();
  await gate.fire("tool_call", calls.ask);
  expect(await gate.stop("tests passed")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({ kind: "terminal", outcome: "skipped_user_question" });
});

test("a verify run that exits 0 but changes a file's mode forces a continuation with its output", async () => {
  writeFileSync(
    join(workspace, "chmod.js"),
    `require("node:fs").chmodSync("src/a.txt", 0o755); console.log("made src/a.txt executable");`,
  );
  configure("med", "bun ../chmod.js");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  expect(await gate.stop("done")).toEqual({
    continue: true,
    additionalContext: expect.stringMatching(
      /did not verify an unchanged tree[\s\S]*last output:\n\s+made src\/a\.txt executable/,
    ),
  });
});

test("a silent verify run that changes the tree says it printed no output", async () => {
  configure("med", "chmod 755 src/a.txt");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  const decision = await gate.stop("done");
  expect(decision).toEqual({
    continue: true,
    additionalContext: expect.stringMatching(/unchanged tree.*\n\s+it printed no output\./),
  });
  expect(JSON.stringify(decision)).not.toContain("last output:");
});

test("a verify failure whose output varies releases after one unchanged retry, and a changed tree retries", async () => {
  writeFileSync(join(workspace, "fail.js"), "console.log(`pid ${process.pid}`); process.exit(1);");
  configure("med", "bun ../fail.js");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  const blocked = { continue: true, additionalContext: expect.stringContaining("last output:") };
  expect(await gate.stop("done")).toEqual(blocked);
  writeFileSync(join(repo, "src/a.txt"), "three\n");
  expect(await gate.stop("done")).toEqual(blocked);
  expect(await gate.stop("done")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({
    kind: "terminal",
    outcome: "released_with_failures",
    release_reason: "stalemate",
  });
});

test("a configured verify command the gate refuses warns at med instead of forcing a continuation", async () => {
  // shell syntax written straight into the config file, past /gates verify's refusal.
  configure("med", "bun test && true");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  expect(await gate.stop("done")).toBeUndefined();
  expect(gate.notices.at(-1)).toEqual({
    message: "gate checker: 1 warning(s) — verify_command_failed",
    level: "info",
  });
});

test("hi warns with no_verify_command when files changed and no verify command is configured", async () => {
  configure("hi");
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  expect(await gate.stop("done")).toBeUndefined();
  expect(gate.notices.at(-1)).toEqual({
    message: expect.stringContaining("no_verify_command"),
    level: "info",
  });
});

test("a med stop after a change releases as passed when the verify command passes in the bound repository root", async () => {
  // the session works in src/, so `ls src/a.txt` succeeds only where the gate bound the request: the repository root.
  const gate = session("main", join(repo, "src"));
  await gate.gates("verify ls src/a.txt");
  await gate.start();
  writeFileSync(join(repo, "src/a.txt"), "two\n");
  expect(await gate.stop("updated the file; tests passed")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({ kind: "terminal", outcome: "passed" });
});

test("an added forbidden marker warns, and a repeated blocking finding releases the stop as a stalemate", async () => {
  const gate = session("main");
  await gate.start();
  writeFileSync(join(repo, "src/b.ts"), `// ${marker}\n`);
  await gate.reportEdit("worker", "src/missing-a.ts");
  expect(await gate.stop("the subagent reported an edit")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("subagent_no_changed_files_list"),
  });
  expect(gate.notices).toContainEqual({
    message: expect.stringContaining("unfinished_code_marker"),
    level: "info",
  });
  // The new report is judged again, but the blocking finding still names the same worker.
  await gate.reportEdit("worker", "src/missing-b.ts");
  expect(await gate.stop("the subagent reported an edit")).toBeUndefined();
  expect(gate.journal.at(-1)).toMatchObject({
    kind: "terminal",
    outcome: "released_with_failures",
    release_reason: "stalemate",
  });
});

test("a fourth blocking stop in a row is released at the continuation cap of three", async () => {
  const gate = session("main");
  await gate.start();
  const decisions: unknown[] = [];
  for (const attempt of [1, 2, 3, 4]) {
    // A distinct worker makes each blocking finding different from the previous one.
    await gate.reportEdit(`worker-${attempt}`, `src/missing-${attempt}.ts`);
    decisions.push(await gate.stop("the subagent reported an edit"));
  }
  const blocked = expect.objectContaining({ continue: true });
  expect(decisions).toEqual([blocked, blocked, blocked, undefined]);
  expect(gate.journal.at(-1)).toMatchObject({
    kind: "terminal",
    outcome: "released_with_failures",
    release_reason: "continuation_cap",
  });
});

test("only an idle user prompt outside a slash command supersedes a continuation", async () => {
  const gate = session("main");
  await gate.start();
  await gate.reportEdit("worker", "src/missing.ts");
  expect(await gate.stop("the subagent reported an edit")).toMatchObject({ continue: true });
  const requestId = gate.journal[0].request_id;

  gate.host.idle = false;
  await gate.fire("input", { source: "interactive", text: "one more detail" });
  await gate.fire("agent_start");
  gate.host.idle = true;
  await gate.fire("input", { source: "interactive", text: "/gates status" });
  await gate.fire("agent_start");
  expect(gate.journal.at(-1)).toMatchObject({ kind: "continuation", request_id: requestId });

  await gate.fire("input", { source: "rpc", text: "a new request" });
  await gate.fire("agent_start");

  expect(gate.journal.slice(1)).toEqual([
    expect.objectContaining({ kind: "continuation", request_id: requestId }),
    expect.objectContaining({ kind: "terminal", request_id: requestId, outcome: "superseded" }),
    expect.objectContaining({ kind: "request_start", request_id: expect.any(String) }),
  ]);
  expect(gate.journal.at(-1)?.request_id).not.toBe(requestId);
});

test("a malformed gate journal on resume reports gate_state_unrecoverable at the next stop", async () => {
  const gate = session("main");
  gate.host.branch = [
    { type: "custom", customType: "omp.gate-checker.journal", data: { invalid: true } },
  ];
  await gate.fire("session_start");
  expect(await gate.stop("done")).toBeUndefined();
  expect(gate.notices).toContainEqual({
    message: expect.stringContaining("gate_state_unrecoverable"),
    level: "info",
  });
});

test("the questionnaire stop decision wins over omnipotence's when the gate has nothing to stop", async () => {
  configure("off");
  const gate = session("main");
  const releases = [
    installStop("omnipotence", "session-main", () => ({
      continue: true,
      additionalContext: "omnipotence",
    })),
    installStop("questionnaire", "session-main", () => ({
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

test("a write or edit that adds a forbidden marker gets an inline notice appended after the host's own result blocks", async () => {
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
  const edited = await gate.fire("tool_result", {
    toolName: "edit",
    toolCallId: "edit-1",
    input: { input: `[src/c.ts#1a2b]\nPUT >6:\n+// ${marker}\n` },
    content: [image],
    details: { path: join(repo, "src/c.ts"), diff: ` 6|one\n+7|// ${marker}` },
    isError: false,
  });
  expect(edited).toEqual({
    content: [image, { type: "text", text: expect.stringContaining("src/c.ts` line 7") }],
  });
});

test("an edit is judged by the files its patch headers name, outside the bound repository too", async () => {
  const gate = session("main");
  await gate.start();
  const outside = join(workspace, "outside#1.ts");
  await gate.fire("tool_call", {
    toolName: "edit",
    toolCallId: "edit-1",
    input: { input: `[src/a.txt#1a2b]\nPUT 1.=1:\n+two\n["${outside}"#3c4d]\nPUT >$:\n+x\n` },
  });
  writeFileSync(outside, "/nonexistent-home/x\n");
  await gate.stop("done");
  expect(gate.notices).toContainEqual({
    message: expect.stringContaining("hardcoded_home_path"),
    level: "info",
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

test("another session's write is blocked while the lease is held, and the reason names the holder's tool call", async () => {
  process.env.OMP_GATE_MUTATION_LEASE_WAIT_MS = "0";
  const holder = session("holder");
  const other = session("other");
  await holder.start();
  await other.start();
  await holder.fire("tool_call", {
    ...calls.write,
    toolCallId: "holder-write",
    sessionId: "holder-call-session",
    input: { path: "src/a.txt" },
  });
  expect(
    await other.fire("tool_call", { ...calls.write, toolCallId: "other-write" }),
  ).toMatchObject({
    block: true,
    reason: expect.stringContaining("tool call: holder-write"),
  });
  await holder.fire("tool_execution_end", { toolCallId: "holder-write", isError: false });
  expect(createLedger(process.env).read().records).toContainEqual(
    expect.objectContaining({
      event: "lease_released",
      request_id: holder.journal[0].request_id,
      holder_request_id: holder.journal[0].request_id,
      session_id: "session-holder",
      holder_session_id: "holder-call-session",
      tool_call_id: "holder-write",
      released: true,
    }),
  );
});

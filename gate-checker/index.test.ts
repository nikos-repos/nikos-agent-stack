import { afterAll, afterEach, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
// the same zod omp hands extensions as pi.zod: it strips unknown keys and rejects shapes the schemas do not allow.
import * as zod from "@oh-my-pi/omptype/zod";
import { installQuestionnaireStop } from "../ask-questionnaire/stop-decision.ts";
import { installOmnipotenceStop } from "../omnipotence/stop-decision.ts";
import gateChecker from "./index.ts";
import { acquirelease, identity, inspectlease, releaselease, releasestalelease } from "./lease.js";
import { auditscope } from "./risks.js";
import { ruleHashes } from "./replay.js";
import { getbaselineblob, resolvescope } from "./scope.js";

// end-to-end probes: each test drives the extension's registered handlers the way omp does and checks the
// observable decision, journal, ledger, or lease state.

const isolatedEnv = ["OMP_GATE_CONFIG", "OMP_GATES_LEVEL", "OMP_GATE_LEDGER", "OMP_GATE_FRUSTRATIONS", "OMP_GATE_MUTATION_LEASE", "OMP_GATE_REPLAY", "PI_CODING_AGENT_DIR"];
const priorEnv = Object.fromEntries(isolatedEnv.map((key) => [key, process.env[key]]));
const roots: string[] = [];
const temp = (prefix: string): string => {
  const path = mkdtempSync(join(tmpdir(), prefix));
  roots.push(path);
  return path;
};
const stateRoot = temp("gates-test-state-");
const agentRoot = temp("gates test agent-");
const replayRoot = temp("gates-test-replay-");
const replayRecords = [...ruleHashes()].map(([rule, ruleHash]) => ({ rule, ruleHash, at: new Date().toISOString(), caught: 1 }));
const commitSkill = join(agentRoot, "skills/git-commit/SKILL.md");
mkdirSync(join(commitSkill, ".."), { recursive: true });
writeFileSync(commitSkill, "---\nname: git-commit\n---\n");
const homePathRule = join(agentRoot, "rules/no-absolute-home-path.md");
mkdirSync(join(homePathRule, ".."), { recursive: true });
writeFileSync(homePathRule, `---\ncondition:\n${[
  "/home/(?:[a-z][a-z0-9._-]*)/",
  "/Users/(?:[A-Za-z][A-Za-z0-9._-]*)/",
  "[A-Za-z]:[\\\\/]+Users[\\\\/]+[^\\\\/\\s\"']+[\\\\/]",
].map((pattern) => `  - ${JSON.stringify(pattern)}\n`).join("")}---\n`);
const configFile = join(stateRoot, "config.json");
process.env.OMP_GATE_CONFIG = configFile;
process.env.OMP_GATES_LEVEL = "low";
process.env.OMP_GATE_LEDGER = join(stateRoot, "ledger.jsonl");
process.env.OMP_GATE_FRUSTRATIONS = join(stateRoot, "frustrations.jsonl");
process.env.OMP_GATE_MUTATION_LEASE = "off";
process.env.OMP_GATE_REPLAY = replayRoot;
process.env.PI_CODING_AGENT_DIR = agentRoot;

const stopReleases: Array<() => void> = [];
afterEach(() => {
  for (const release of stopReleases.splice(0)) release();
});
afterAll(() => {
  for (const root of roots.reverse()) rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(priorEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
// fixture repositories ignore the machine's global and system git config, such as a global commit-msg hook.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf-8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
const repository = () => {
  const cwd = temp("gates-test-repo-");
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "test@example.invalid");
  git(cwd, "config", "user.name", "test");
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/a.txt"), "one\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "initial");
  return cwd;
};
const config = (cwd: string, level: string, verifyCommand: string | null): void => {
  const verify = verifyCommand === null ? {} : { [identity(cwd).common_dir]: verifyCommand };
  const path = process.env.OMP_GATE_CONFIG;
  if (!path) throw new Error("OMP_GATE_CONFIG is not set");
  writeFileSync(path, `${JSON.stringify({ level, verify })}\n`);
};

const harness = (cwd: string, level: string | null, verifyCommand: string | null = null, leaseEnabled = false, records = replayRecords) => {
  process.env.OMP_GATE_MUTATION_LEASE = leaseEnabled ? "on" : "off";
  if (level !== null) config(cwd, level, verifyCommand);
  writeFileSync(join(replayRoot, "records.json"), JSON.stringify(records));
  type HandlerResult = { decision?: string; reason: string; continue?: boolean; additionalContext: string; block?: boolean; systemPrompt?: string[] };
  type EventHandler = (event: unknown, context: ExtensionContext) => unknown;
  type ToolResult = { isError?: boolean; additionalContext?: string; content?: Array<{ type: string; text?: string }> };
  type RegisteredTool = { name: string; execute: (...args: unknown[]) => Promise<ToolResult> | ToolResult };
  const isHandlerResult = (value: unknown): value is HandlerResult => typeof value === "object" && value !== null;
  const handlers: Record<string, (event: unknown, context: ExtensionContext) => Promise<HandlerResult | undefined>> = {};
  const commands: Record<string, (args: string, context: ExtensionContext) => Promise<void> | void> = {};
  const tools: Record<string, RegisteredTool> = {};
  const events: Record<string, EventHandler> = {};
  type EntryData = Record<string, unknown> & { baseline_snapshots_hash?: string | null };
  const entries: Array<{ customType: string; data: EntryData }> = [];
  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string }> = [];
  const warnings: Array<{ message: string; error: string }> = [];
  const session = {
    branch: [] as Array<Record<string, unknown>>,
    id: `session-${Math.random()}`,
    file: join(stateRoot, `session-${Math.random()}.jsonl`),
  };
  const context = {
    cwd,
    hasUI: true,
    sessionManager: {
      getBranch: () => session.branch,
      getSessionId: () => session.id,
      getSessionFile: () => session.file,
    },
    ui: {
      notify: (message: string, levelName: string) => notices.push({ message, level: levelName }),
      setStatus: (key: string, text: string) => statuses.push({ key, text }),
    },
  } as unknown as ExtensionContext;
  gateChecker({
    zod,
    logger: { warn: (message: string, { error }: { error: string }) => warnings.push({ message, error }) },
    on: (name: string, handler: EventHandler) => {
      handlers[name] = async (event, handlerContext) => {
        const result = await handler(event, handlerContext);
        return isHandlerResult(result) ? result : undefined;
      };
    },
    registerCommand: (name: string, value: { handler: (args: string, context: ExtensionContext) => Promise<void> | void }) => {
      commands[name] = value.handler;
    },
    registerTool: (tool: RegisteredTool) => { tools[tool.name] = tool; },
    events: { on: (name: string, handler: EventHandler) => { events[name] = handler; return () => { delete events[name]; }; } },
    appendEntry: (customType: string, data: unknown) => {
      if (typeof data === "object" && data !== null) entries.push({ customType, data: data as EntryData });
    },
  } as unknown as ExtensionAPI);
  return { cwd, handlers, commands, tools, events, entries, notices, statuses, warnings, session, context };
};
type Probe = ReturnType<typeof harness>;

const start = async (probe: Probe): Promise<void> => {
  await probe.handlers.session_start({}, probe.context);
  await probe.handlers.agent_start({}, probe.context);
};
const finish = async (probe: Probe, text: string) => {
  probe.session.branch = [{ type: "message", message: { role: "assistant", content: text } }];
  return probe.handlers.session_stop({}, probe.context);
};
const writeChange = async (probe: Probe, text: string, id = "write-1", path = "src/a.txt") => {
  const input = { path };
  await probe.handlers.tool_call({ toolName: "write", toolCallId: id, input }, probe.context);
  writeFileSync(join(probe.cwd, path), text);
  await probe.handlers.tool_result({
    toolName: "write",
    toolCallId: id,
    input,
    content: [{ type: "text", text: "written" }],
    isError: false,
  }, probe.context);
};

test("invalid config JSON warns and keeps the environment level armed", async () => {
  writeFileSync(configFile, "{");
  const probe = harness(repository(), null);
  await start(probe);
  const result = await finish(probe, "modified `src/missing.ts`");
  assert(
    probe.statuses.some(({ text }) => text.includes("gate: low · ⚠ config unreadable")) &&
    probe.warnings.some(({ error }) => error.includes(configFile)) &&
    result === undefined && probe.notices.some(({ message }) => message.includes("fabricated_modification")),
    "invalid config JSON must identify the file and leave low armed, warning instead of blocking",
  );
});

test("/gates-verify sets, shows, and clears only the session repository's command", async () => {
  const first = harness(repository(), "medium");
  const second = harness(repository(), null);
  const command = "true  --Fixture";
  const none = `verify: no command set for this repository\nsource: ${configFile}`;
  await first.commands["gates-verify"](command, first.context);
  assert(JSON.parse(readFileSync(configFile, "utf8")).verify[identity(first.cwd).common_dir] === command, "the command must be stored under the first repository's common directory");
  await second.commands["gates-disable"]("", second.context);
  await first.commands["gates-verify"](command, first.context);
  assert(first.statuses.at(-1)?.text.includes("gate: medium"), "saving a verifier must not adopt another session's level");
  await first.commands["gates-verify"]("", first.context);
  assert(first.notices.at(-1)?.message === `verify: ${command}\nsource: ${configFile}`, "a level change from a stale session must preserve the verifier and its text");
  await second.commands["gates-verify"]("", second.context);
  assert(second.notices.at(-1)?.message === none, "a different repository must have no verifier");
  await first.commands["gates-verify"]("off", first.context);
  await first.commands["gates-verify"]("", first.context);
  assert(first.notices.at(-1)?.message === none, "off must clear the persisted repository verifier");
});

test("a no-change user question releases as skipped_user_question", async () => {
  const probe = harness(repository(), "medium");
  await start(probe);
  await probe.handlers.tool_call({ toolName: "ask", toolCallId: "ask-optional", input: {} }, probe.context);
  const result = await finish(probe, "waiting for the user's answer");
  assert(result === undefined, "a no-change user question must release");
  assert(probe.entries.some((entry) => entry.data.kind === "terminal" && entry.data.outcome === "skipped_user_question"), "a no-change user question must close as skipped_user_question");
});

test("a user question does not bypass journal recovery", async () => {
  const probe = harness(repository(), "medium");
  probe.session.branch = [{ type: "custom", customType: "omp.gate-checker.journal", data: { invalid: true } }];
  await probe.handlers.session_start({}, probe.context);
  await probe.handlers.tool_call({ toolName: "ask", toolCallId: "ask-recovery", input: {} }, probe.context);
  const result = await finish(probe, "waiting for the user's answer");
  assert(result?.additionalContext.includes("recovery_required"), "a user question must not bypass journal recovery");
});

test("a request left open by a crash does not poison later restores", async () => {
  const probe = harness(repository(), "medium");
  const entry = (data: Record<string, unknown>) => ({ type: "custom", customType: "omp.gate-checker.journal", data: { version: 1, repo_root: probe.cwd, baseline_sha: null, baseline_dirty: [], policy_fingerprint: "old", ...data } });
  probe.session.branch = [entry({ kind: "request_start", request_id: "crashed" }), entry({ kind: "request_start", request_id: "later" }), entry({ kind: "terminal", request_id: "later", outcome: "passed" })];
  await start(probe);
  await probe.handlers.agent_start({}, probe.context);
  assert(probe.entries.some((entry) => entry.data.kind === "terminal" && entry.data.outcome === "superseded"), "a request still open at the next agent start must close as superseded");
  await probe.handlers.tool_call({ toolName: "read", toolCallId: "read-restored", input: { path: "src/a.txt" } }, probe.context);
  assert(await finish(probe, "looked again") === undefined, "a request left open by a crash must not force recovery once a later request closed");
});

test("restoring a request keeps its unreadable first-touch evidence", async () => {
  const probe = harness(repository(), "medium");
  const path = join(temp("gates-test-external-"), "unreadable.txt");
  symlinkSync(path, path);
  await start(probe);
  await probe.handlers.tool_call({ toolName: "write", toolCallId: "write-external", input: { path } }, probe.context);
  rmSync(path);
  writeFileSync(path, "new content\n");
  const first = await finish(probe, "updated the external file");
  probe.session.branch = probe.entries.map((entry) => ({ type: "custom", ...entry }));
  probe.session.branch.push({
    type: "custom", customType: probe.entries[0].customType, data: {
      version: 1, kind: "verify", request_id: probe.entries[0].data.request_id,
      verify_id: "legacy-verifier", outcome: "failed", tree_fingerprint: "legacy-tree",
    }
  });
  await probe.handlers.session_tree({}, probe.context);
  await probe.handlers.session_stop({}, probe.context);
  assert(
    first?.additionalContext.includes("scope_unavailable") &&
    probe.entries.at(-1)?.data.outcome === "released_with_failures",
    "restoring the same request must not pass when its first-touch evidence is missing",
  );

  const live = harness(repository(), "medium");
  const external = join(temp("gates-test-external-"), "live.ts");
  writeFileSync(external, "export const value = 1;\n");
  await start(live);
  await live.handlers.tool_call({ toolName: "write", toolCallId: "write-live", input: { path: external } }, live.context);
  writeFileSync(external, `export const value = 2;\n// ${"TO" + "DO"}: implement\n`);
  live.session.branch = live.entries.map((entry) => ({ type: "custom", ...entry }));
  await live.handlers.session_switch({}, live.context);
  const restored = await finish(live, "updated the external file");
  assert(restored?.additionalContext.includes("forbidden_marker"), "restoring the live request must retain readable first-touch snapshots");
});

test("record_frustration validates records and binds session identity on the server", async () => {
  const probe = harness(repository(), "medium");
  await start(probe);
  const input = { agent_id: "main", primary_goal: "optional capture validation", complaint: "none", type: "none", severity: "low", evidence: [] };
  const invalidClean = await probe.tools.record_frustration.execute("invalid-clean", { ...input, complaint: "actual friction" }, undefined, undefined, probe.context);
  assert(invalidClean.isError === true, "optional records must retain clean-record validation");
  const invalidType = await probe.tools.record_frustration.execute("invalid-type", { ...input, type: "not-in-taxonomy" }, undefined, undefined, probe.context);
  assert(invalidType.isError === true, "optional records must retain taxonomy validation");
  const invalidEvidence = await probe.tools.record_frustration.execute("invalid-evidence", { ...input, type: "tooling", complaint: "fixture error" }, undefined, undefined, probe.context);
  assert(invalidEvidence.isError === true, "real optional friction must still require valid evidence");
  const accepted = await probe.tools.record_frustration.execute("valid-optional", { ...input, session_file: "forged-child.jsonl", session_id: "forged-child", request_id: "forged-request", source: "auto" }, undefined, undefined, probe.context);
  assert(accepted.isError !== true, "valid optional record should be accepted");
  const frustrationPath = process.env.OMP_GATE_FRUSTRATIONS;
  assert(frustrationPath, "OMP_GATE_FRUSTRATIONS is not set");
  const records: Array<Record<string, unknown>> = readFileSync(frustrationPath, "utf8").trim().split("\n").map((line: string) => JSON.parse(line) as Record<string, unknown>);
  const stored = records.find((record: Record<string, unknown>) => record.primary_goal === input.primary_goal);
  assert(stored?.session_file === probe.session.file && stored.session_id === probe.session.id && stored.source === "agent" && stored.request_id !== "forged-request", "optional record caller must not override server-bound session/request/source identity");
});

test("high blocks failed verification and dirty tracked work", async () => {
  const probe = harness(repository(), "high", "false");
  await start(probe);
  await writeChange(probe, "two\n");
  const result = await finish(probe, "updated the file");
  assert(result?.continue === true, "high must block failed verification and dirty tracked work");
  assert(result.additionalContext.includes("verify_failed"), "high must report verify_failed");
  assert(result.additionalContext.includes("uncommitted_changes"), "high must report dirty tracked work");
});

test("shell syntax in a verify command cannot back a test-success claim", async () => {
  for (const command of ["cd ../B && bun test", "false || true"]) {
    const probe = harness(repository(), "medium", command);
    await start(probe);
    await writeChange(probe, "two\n");
    const result = await finish(probe, "tests passed");
    assert(result?.continue === true, `${command} must block in medium`);
    assert(result.additionalContext.includes("verify_failed") && result.additionalContext.includes("needs a shell"), `${command} must be refused by verification`);
    assert(result.additionalContext.includes("unverified_test_claim"), `${command} must not back the test claim`);
  }
  const cwd = repository();
  const control = harness(cwd, "medium");
  await start(control);
  const controlFingerprint = control.entries.find(({ data }) => data.kind === "request_start")?.data.policy_fingerprint;
  const loop = join(temp("gates-verify-loop-"), "loop");
  symlinkSync(loop, loop);
  writeFileSync(configFile, JSON.stringify({ level: "medium", verify: { [loop]: "true" } }));
  const unresolved = harness(cwd, null);
  await start(unresolved);
  const unresolvedFingerprint = unresolved.entries.find(({ data }) => data.kind === "request_start")?.data.policy_fingerprint;
  assert(unresolvedFingerprint !== controlFingerprint, "an unresolved verifier must not fingerprint as an absent verifier");
  const result = await finish(unresolved, "tests passed");
  assert(result?.continue === true && result.additionalContext.includes("verify_failed") &&
    result.additionalContext.includes("verify command could not be resolved") && result.additionalContext.includes("ELOOP"),
    "a lookup error must fail verification when a test-success claim is made");
});

test("medium releases verified work next to an untracked nested repository", async () => {
  const cwd = repository();
  mkdirSync(join(cwd, "nested"));
  git(join(cwd, "nested"), "init", "-q");
  const probe = harness(cwd, "medium", "true");
  await start(probe);
  await writeChange(probe, "two\n");
  const result = await finish(probe, "updated the file; tests passed");
  assert(result === undefined, "medium must release verified uncommitted work");
  assert(probe.entries.find((entry) => entry.data.kind === "request_start")?.data.baseline_sha, "an untracked nested repository must not switch the request to no-git mode");
  assert(probe.entries.some((entry) => entry.data.kind === "verify"), "journal must record verification");
  assert(probe.entries.some((entry) => entry.data.kind === "terminal"), "journal must record terminal outcome");

  await probe.handlers.agent_start({}, probe.context);
  const firstEntry = probe.entries.length;
  const readOnlyResult = await finish(probe, "all tests pass");
  const verifyRuns = probe.entries.slice(firstEntry).filter(({ data }) => data.kind === "verify");
  assert(readOnlyResult === undefined && verifyRuns.length === 1, "a read-only test-success claim must release after exactly one configured verification run");
});

test("baseline dirt is journaled as hashes and diffed from the blob store", async () => {
  const cwd = repository();
  writeFileSync(join(cwd, "src/b.ts"), "export const b = 1;\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "add b");
  const before = `export const b = 1;\n// ${"FIX" + "ME"}: left before the request\n`;
  writeFileSync(join(cwd, "src/b.ts"), before);
  const probe = harness(cwd, "medium", "true");
  await start(probe);
  const entry = probe.entries.find((entry) => entry.data.kind === "request_start")?.data;
  assert(entry && typeof entry.request_id === "string" && typeof entry.baseline_snapshots_hash === "string" && !("baseline_snapshots" in entry), "the journal must carry the request ID and one baseline blob hash, never the snapshot map");
  const journaled = getbaselineblob(cwd, entry.request_id, entry.baseline_snapshots_hash)?.["src/b.ts"];
  assert(journaled?.hash && !("content" in journaled), "the baseline blob must carry path hashes, never the content");
  writeFileSync(join(cwd, "src/b.ts"), `${before}// ${"TO" + "DO"}: implement\n`);
  const result = await finish(probe, "updated the file");
  assert(result !== undefined && result.additionalContext.includes("src/b.ts` line 3"), "the line added during the request must be judged");
  assert(!result.additionalContext.includes("src/b.ts` line 2"), "baseline dirt must stay out of the request");
  writeFileSync(join(cwd, "src/b.ts"), before);
  await finish(probe, "restored the file");
  assert(probe.entries.some(({ data }) => data.kind === "terminal" && data.request_id === entry.request_id)
    && !existsSync(join(cwd, ".git", "omp-gates", "blobs", entry.request_id)), "the terminal event must remove this request's blob directory");
});

test("audit reports an untracked nested repository as nested_repo, not binary content", () => {
  const cwd = repository();
  mkdirSync(join(cwd, "nested"));
  git(join(cwd, "nested"), "init", "-q");
  const scope = resolvescope({ kind: "uncommitted", cwd });
  const ids = auditscope(scope).findings.map((finding) => finding.id);
  assert(scope.files.some((file) => file.type === "nested_repo"), "the nested repository must be typed nested_repo");
  assert(ids.includes("risk.nested_repo") && !ids.includes("risk.binary"), "a nested repository must not be reported as binary content");
});

test("an unchanged large untracked file from before the request does not block scope", async () => {
  const cwd = repository();
  writeFileSync(join(cwd, "notes.txt"), "x".repeat(2 * 1024 * 1024 + 1));
  const probe = harness(cwd, "medium", "true");
  await start(probe);
  await writeChange(probe, "two\n");
  assert(await finish(probe, "updated the file") === undefined, "unchanged baseline dirt must not be read as request content");
});

test("committing after interrogate keeps the interrogation", async () => {
  const probe = harness(repository(), "medium", "true");
  await start(probe);
  await writeChange(probe, "export const value = 1;\n", "write-new", "src/new.ts");
  await probe.tools.interrogate.execute("interrogate-1", { unnecessary: "none", deleted: "none", simplified: "none" }, undefined, undefined, probe.context);
  git(probe.cwd, "add", ".");
  git(probe.cwd, "commit", "-q", "-m", "add new");
  assert(await finish(probe, "added the file and committed it") === undefined, "committing after interrogate must not reopen the interrogation");
});

test("a manual test run does not back a test-success claim", async () => {
  const probe = harness(repository(), "medium");
  await start(probe);
  await writeChange(probe, "two\n");
  await probe.handlers.tool_result({ toolName: "bash", toolCallId: "test", input: { command: "bun test" }, content: [], isError: false }, probe.context);
  const result = await finish(probe, "tests passed");
  assert(result?.additionalContext.includes("unverified_test_claim") && result.additionalContext.includes("no_test_run"), "only configured verification can back the claim and satisfy medium's verification gate");
});

test("low warns instead of blocking and records gate telemetry", async () => {
  const ledgerPath = process.env.OMP_GATE_LEDGER;
  assert(ledgerPath, "OMP_GATE_LEDGER is not set");
  const offset = existsSync(ledgerPath) ? readFileSync(ledgerPath).length : 0;
  const probe = harness(repository(), "low", "false");
  await start(probe);
  await writeChange(probe, "two\n");
  const result = await finish(probe, "updated the file");
  assert(result === undefined, "low must warn instead of blocking failed delivery gates");
  assert(probe.notices.some((notice: { message: string }) => notice.message.includes("warning")), "low must surface warnings");
  const rows = readFileSync(ledgerPath).subarray(offset).toString("utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const request = probe.entries.find(({ data }) => data.kind === "request_start")?.data;
  assert(rows.some(({ event, severity }) => event === "gate_eval" && severity === "warn") &&
    typeof request?.request_id === "string" &&
    rows.every(({ session_id, request_id }) => session_id === probe.session.id && request_id === request.request_id),
    "warnings must write telemetry and every row must carry the active session and request ids");
  const receipt = probe.entries.find(({ data }) => data.kind === "verify")?.data;
  assert(typeof receipt?.verify_id === "string" && receipt.root === request.repo_root &&
    typeof receipt.tree_key === "string" && receipt.command === "false" && receipt.passed === false &&
    rows.some((row) => row.verify_id === receipt.verify_id && row.root === receipt.root && row.tree_key === receipt.tree_key &&
      row.command === receipt.command && row.passed === receipt.passed && row.outcome === "failed"),
    "the failed verification must have the same receipt in the journal and ledger");
});

test("medium warns for a family without current replay and blocks with it", async () => {
  const unproven = harness(repository(), "medium", null, false,
    replayRecords.filter(({ rule }) => rule !== "unverified_test_claim"));
  const proven = harness(repository(), "medium");
  await start(unproven);
  await unproven.commands["gates-engage"]("", unproven.context);
  assert(unproven.notices.at(-1)?.message.includes("blocks only after replay: citation"),
    "the level description must show the unproven family even after records change on disk");
  const claim = "modified `src/missing.ts`";
  const result = await finish(unproven, claim);
  const status = unproven.statuses.at(-1)?.text;
  assert(result === undefined && status?.includes("unsettled") && status.includes("fabricated_modification") &&
    !status.includes("passed") && unproven.entries.at(-1)?.data.outcome === "passed_with_warnings",
    "a current rule in an unproven family must warn without a passing status");
  await start(proven);
  assert((await finish(proven, claim))?.additionalContext.includes("fabricated_modification"),
    "a new extension with all family records must still block the same finding");
});

test("off skips fabricated-claim enforcement", async () => {
  const probe = harness(repository(), "off");
  await start(probe);
  const result = await finish(probe, "modified `src/missing.ts`");
  assert(result === undefined, "off must skip fabricated-claim enforcement");
});

test("subagents receive the gate contract once and their manifests must match the diff", async () => {
  const probe = harness(repository(), "medium", "true");
  await start(probe);
  await writeChange(probe, "two\n");
  const taskInput = { agent: "reviewer", isolated: true, task: "inspect the change" };
  const routed = await probe.handlers.tool_call({ toolName: "task", toolCallId: "task-1", input: taskInput }, probe.context);
  assert(routed === undefined, "task arguments must stay untouched so the contract cannot compound through parent history");
  const child = { ...probe.context, agent: { kind: "sub" } } as unknown as ExtensionContext;
  const prompt = await probe.handlers.before_agent_start({ systemPrompt: ["base"] }, child);
  assert(prompt?.systemPrompt?.filter((block) => block.includes("changed-files")).length === 1, "subagents must receive the gate contract exactly once");
  assert(await probe.handlers.before_agent_start({ systemPrompt: ["base"] }, probe.context) === undefined, "the main session must not receive the subagent contract");
  await probe.handlers.tool_result({
    toolName: "task",
    toolCallId: "task-text",
    input: taskInput,
    content: [{ type: "text", text: "changed `src/text-only.ts`\n<changed-files>\nsrc/text-only.ts\n</changed-files>" }],
    isError: false,
  }, probe.context);
  await probe.handlers.tool_result({
    toolName: "task",
    toolCallId: "task-1",
    input: taskInput,
    content: [
      { type: "text", text: "review complete" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
    details: { results: [{ id: "reviewer", output: "changed `src/missing.ts`", structuredOutput: { data: { changed_files: ["src/missing.ts"] } } }] },
    isError: false,
  }, probe.context);
  const result = await finish(probe, "the subagent reported its change");
  assert(
    result?.additionalContext.includes("subagent_manifest_mismatch") && !result.additionalContext.includes("src/text-only.ts"),
    "native subagent manifests must match the request diff; outer task result text is not provenance",
  );
});

test("no-git first-touch snapshots catch added markers", async () => {
  const cwd = temp("gates-test-no-git-");
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/a.ts"), "export const value = 1;\n");
  const probe = harness(cwd, "medium");
  await start(probe);
  const fixtureHome = join("/home", "gate-fixture", "example");
  await writeChange(probe, `export const value = 2;\n// ${"TO" + "DO"}: implement\n// ${fixtureHome}\n`, "write-1", "src/a.ts");
  const result = await finish(probe, "updated the file");
  if (!result) throw new Error("expected a continuation for the no-git findings");
  assert(result?.additionalContext.includes("forbidden_marker"), "no-git first-touch snapshots must catch added markers");
  assert(result.additionalContext.includes("no-absolute-home-path"), "stop must catch added home paths without a native rule event");
  assert(result?.additionalContext.includes("no_test_run"), "a no-git request must have no verifier");
  assert(probe.statuses.some((status) => status.text.includes("low: no git")), "no-git mode must be visible");
});

test("raw git commit is blocked and routed to the eval commit namespace", async () => {
  const probe = harness(repository(), "medium", "true");
  await start(probe);
  for (const command of ["git diff --cached --quiet || git commit -am 'msg'", "git -C . commit -m msg", "git -c user.name=x commit -m msg", "command git commit -m msg", "git commit --amend --no-edit"]) {
    const routed = await probe.handlers.tool_call({ toolName: "bash", toolCallId: "bash-1", input: { command } }, probe.context);
    assert(routed?.block === true && routed.reason.includes("commit.draft()"), `raw git commit must be routed to the eval commit namespace: ${command}`);
  }
});

test("the lease protocol recovers dead claimants and stale holders without losing fencing", async () => {
  const cwd = repository();
  const lease = await acquirelease({
    cwd,
    owner_id: "owner-1",
    request_id: "request-1",
    session_id: "session-1",
    session_file: join(stateRoot, "lease-session.jsonl"),
    agent_id: "main",
    tool_call_id: "write-1",
    tool_name: "write",
    target: "src/a.txt",
    acquisition_wait_ms: 0,
  });
  assert(lease.acquired === true, "mutation lease must acquire");
  assert(inspectlease({ cwd }).status === "held", "mutation lease must be inspectable");
  writeFileSync(join(lease.path, "lease.json.claims", "000-dead"), `${JSON.stringify({
    token: "dead-claim",
    pid: 2_147_483_647,
    claimed_at: lease.heartbeat_at,
  })}\n`);
  assert(releaselease(lease, {
    now: lease.heartbeat_at + 3_000,
    dead_pid_grace_ms: 2_000,
  }), "release must reclaim a dead contender claim and free its owner's lease");
  assert(inspectlease({ cwd }).status === "free", "released mutation lease must be free");
  const stale = await acquirelease({
    cwd,
    owner_id: "owner-2",
    request_id: "request-2",
    session_id: "session-2",
    session_file: join(stateRoot, "stale-session.jsonl"),
    agent_id: "main",
    tool_call_id: "write-2",
    tool_name: "write",
    target: "src/a.txt",
    acquisition_wait_ms: 0,
  });
  assert(stale.pid === process.pid, "stale recovery fixture must keep a live holder pid");
  mkdirSync(join(stale.path, ".guard"));
  const staleClaims = join(stale.path, "lease.json.claims");
  const deadWinner = join(staleClaims, "dead-stale-claim");
  writeFileSync(deadWinner, `${JSON.stringify({
    token: "dead-stale-claim",
    pid: 2_147_483_647,
    claimed_at: stale.heartbeat_at,
  })}\n`);
  linkSync(deadWinner, join(staleClaims, ".winner"));
  assert(releasestalelease(stale, {
    now: stale.heartbeat_at + 2_000,
    stale_heartbeat_ms: 1_000,
  }), "expired heartbeat must release even while the holder pid remains live");
  assert(inspectlease({ cwd }).status === "free", "stale recovery must clear the held lease");
  const successor = await acquirelease({
    cwd,
    owner_id: "owner-3",
    request_id: "request-3",
    session_id: "session-3",
    session_file: join(stateRoot, "successor-session.jsonl"),
    agent_id: "main",
    tool_call_id: "write-3",
    tool_name: "write",
    target: "src/a.txt",
    acquisition_wait_ms: 0,
  });
  assert(successor.acquired === true, "successor must acquire after stale recovery");
  assert(!releaselease(stale), "stale owner must not release its successor");
  assert(inspectlease({ cwd }).record.token === successor.token, "successor fencing token must remain current");
  assert(releaselease(successor), "successor must release its own lease");
  const scope = identity(cwd);
  const pausedPath = join(scope.common_dir, "omp-gates", "leases", scope.key);
  mkdirSync(pausedPath, { recursive: true });
  writeFileSync(join(pausedPath, "lease.init"), `${JSON.stringify({
    pid: process.pid,
    claimed_at: 0,
    token: "paused-initializer",
  })}\n`);
  const paused = await acquirelease({
    cwd,
    owner_id: "owner-4",
    request_id: "request-4",
    session_id: "session-4",
    session_file: join(stateRoot, "paused-session.jsonl"),
    agent_id: "main",
    tool_call_id: "write-4",
    tool_name: "write",
    target: "src/a.txt",
    acquisition_wait_ms: 0,
    now: 31_000,
  });
  assert(paused.acquired === false && paused.status === "initializing", "live initializer must not be reclaimed by age");
  writeFileSync(join(pausedPath, "lease.init"), `${JSON.stringify({
    pid: 2_147_483_647,
    claimed_at: 0,
    token: "paused-initializer",
  })}\n`);
  const recovered = await acquirelease({
    cwd,
    owner_id: "owner-5",
    request_id: "request-5",
    session_id: "session-5",
    session_file: join(stateRoot, "recovered-session.jsonl"),
    agent_id: "main",
    tool_call_id: "write-5",
    tool_name: "write",
    target: "src/a.txt",
    acquisition_wait_ms: 0,
    now: 31_000,
    dead_pid_grace_ms: 2_000,
  });
  assert(recovered.acquired === true && recovered.recovered === true, "dead initializer must be reclaimed");
  assert(recovered.token !== "paused-initializer", "recovered initializer must publish a new generation token");
  assert(releaselease(recovered), "recovered initializer successor must release");
});

test("one turn's destructive calls share the lease from the first tool call to the last tool end", async () => {
  const cwd = repository();
  const probe = harness(cwd, "medium", "true", true);
  await start(probe);
  const write = { path: "src/a.txt", content: "leased\n" };
  const bash = { command: "rm -f src/b.txt" };
  const end = (toolName: string, toolCallId: string) =>
    probe.handlers.tool_execution_end({ toolName, toolCallId, result: {}, isError: false }, probe.context);
  // omp emits tool_call for every call of a turn before it runs any of them.
  const first = await probe.handlers.tool_call({ toolName: "write", toolCallId: "lease-write", input: write }, probe.context);
  const second = await probe.handlers.tool_call({ toolName: "bash", toolCallId: "lease-bash", input: bash }, probe.context);
  assert(first?.block !== true && second?.block !== true, "calls of one turn must not wait on their own session's lease");
  assert(inspectlease({ cwd }).status === "held", "the tool call must hold a lease during mutation");
  await end("write", "lease-write");
  assert(inspectlease({ cwd }).status === "held", "the lease must stay held while a sharing call still runs");
  await end("bash", "lease-bash");
  assert(inspectlease({ cwd }).status === "free", "the last tool end must release the lease");
});

test("stop_hook_active reaches the omnipotence stop decision", async () => {
  const probe = harness(repository(), "off");
  const seen: Array<boolean | undefined> = [];
  stopReleases.push(installOmnipotenceStop(probe.session.id, (event: { stop_hook_active?: boolean }) => {
    seen.push(event.stop_hook_active);
    if (event.stop_hook_active) return;
    return { decision: "block", reason: "pending effect" };
  }));
  const active = await probe.handlers.session_stop({ stop_hook_active: true }, probe.context);
  assert(active === undefined && seen[0] === true, "active stop hook must suppress a repeated omnipotence block");
  const inactive = await probe.handlers.session_stop({ stop_hook_active: false }, probe.context);
  assert(inactive?.decision === "block" && seen[1] === false, "inactive stop hook must retain pending-effect blocking");
  const absent = await probe.handlers.session_stop({}, probe.context);
  assert(absent?.decision === "block" && seen[2] === undefined, "legacy events must retain pending-effect blocking");
});

test("the questionnaire stop decision precedes omnipotence", async () => {
  const probe = harness(repository(), "off");
  const releaseQuestionnaire = installQuestionnaireStop(probe.session.id, () => ({ continue: true, additionalContext: "questionnaire" }));
  stopReleases.push(releaseQuestionnaire);
  stopReleases.push(installOmnipotenceStop(probe.session.id, () => ({ continue: true, additionalContext: "omnipotence" })));
  await start(probe);
  const questionnaire = await finish(probe, "waiting");
  assert(questionnaire?.additionalContext === "questionnaire", "questionnaire must precede omnipotence");
  releaseQuestionnaire();
  const omnipotence = await finish(probe, "waiting");
  assert(omnipotence?.additionalContext === "omnipotence", "omnipotence must run after questionnaire");
});

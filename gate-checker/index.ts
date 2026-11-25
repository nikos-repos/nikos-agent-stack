import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFileSync, execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { randomUUID } from "node:crypto";
import {
  COMMIT_CLEAN_CMD,
  MANIFEST_CLOSE,
  MANIFEST_JSON_KEYS,
  MANIFEST_OPEN,
  checkAddedLines,
  contentToAdded,
  diffByLineSet,
  hashContent,
  homePathConditions,
  loadForbiddenMarkers,
  makeClaimMatcher,
  isInside,
  normalizePath,
  parseDiffAdditions,
  rawCommitIn,
  readSnapshot,
} from "./predicates.js";
import * as ledger from "./ledger.js";
import { LEVELS, configPath, describeLevel, environmentConfig, loadConfig, policyFor, saveConfig, setVerifyFor, verifyFor } from "./config.js";
import type { Finding, GateConfig, LedgerEnvelope, ReplayRecord, VerifyReceipt } from "./contract.ts";
import { capturebaseline, getbaselineblob, putbaselineblob, removebaselineblobs, reporoot, resolvescope } from "./scope.js";
import { mergeprovenance, provenancefromdetails, provenancefromevent } from "./provenance.js";
import { journal_type, journal_version, journalfrombranch } from "./journal.js";
import { identity } from "./lease.js";
import { auditscope } from "./risks.js";
import { createMutationLease } from "./mutation-lease.ts";
import { readRecords, ruleHashes } from "./replay.js";
import { release, settle, statusText, unproven } from "./settlement.ts";
import {
  appendRecord as appendFrustration,
  FIXED_SEVERITIES,
  FIXED_TYPES,
  validateRecord as validateFrustration,
} from "./frustrations.js";
import { questionnaireStop } from "../ask-questionnaire/stop-decision.ts";
import { omnipotenceStop } from "../omnipotence/stop-decision.ts";

type Policy = ReturnType<typeof policyFor>;
type AddedLine = { line: number; text: string };
type AddedMap = Map<string, AddedLine[]>;
// a content block as omp sends it: text, image, thinking, or tool call; only text blocks carry `text`.
type ContentBlock = { type: string; text?: string };
type TaskInput = { task?: string; context?: string; tasks?: TaskInput[] };
export type ToolInput = {
  cwd?: string;
  path?: string;
  paths?: string[];
  content?: string;
  newText?: string;
  input?: string;
  _input?: string;
  command?: string;
  task?: string;
  context?: string;
  tasks?: TaskInput[];
};
type StructuredManifest = {
  changed?: string[];
  changedFiles?: string[];
  changed_files?: string[];
  manifest?: string[];
};
type AgentResult = { id: string; output?: string; structuredOutput?: { data?: StructuredManifest } };
export type ToolDetails = {
  diff?: string;
  results?: AgentResult[];
};
type InterrogationAnswers = { unnecessary: string; deleted: string; simplified: string };
type SubagentEvidence = { id: string; report: string; manifest: string[] | null };
type TurnEvidence = {
  askedUser: boolean;
  wroteFiles: boolean;
  snapshotTags: Set<string>;
  subagents: SubagentEvidence[];
  baselineSha: string | null;
  baselineDirty: Set<string>;
  baselineSnapshots: object;
  baselineError: string | null;
  repoRoot: string | null;
  verifyCommand: string | null;
  verifyError: string | null;
  preTouch: Map<string, string | null | { error: string }>;
  warnedRepoRoots: Set<string>;
  judgedSubagents: Set<string>;
  verifyPassed: boolean;
  flaggedInline: Set<string>;
  hadtoolerror: boolean;
  interrogations: Map<string, InterrogationAnswers>;
  hadblockingfailure: boolean;
  fingerprintFailureLogged: boolean;
};
// omp's zod validates each untrusted host event before a handler reads it.
type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
type Continuation = { continue: true; additionalContext: string };
type DiffEvidence = { changed: Set<string>; added: AddedMap };
type JournalFields = Partial<VerifyReceipt> & {
  outcome?: string;
  release_reason?: string;
  repo_root?: string | null;
  baseline_sha?: string | null;
  baseline_dirty?: string[];
  baseline_snapshots_hash?: string | null;
  policy_fingerprint?: string;
  tree_fingerprint?: string;
  failure_hash?: string | null;
  continuation?: number;
  unnecessary?: string;
  deleted?: string;
  simplified?: string;
  path?: string;
  error?: string;
};
type TerminalFields = { release_reason?: string };
type RequestState = {
  assistantText: string;
  cwd: string;
  taxonomyRoot: string;
  hasGit: boolean;
  gitCwd: string;
  markers: string[];
  changedFiles: Set<string>;
  added: AddedMap;
  watched: Set<string> | null;
  dayOneTrigger: boolean;
  canAdjudicate: boolean;
  changedCount: number;
};

const SNAPSHOT_TAG_RE = /\[([^\]]+?)#([0-9A-Fa-f]{4})\]/g;
const TEST_PASS_RE = /\b(?:tests?|specs?|suite)\s+(?:pass(?:ed|es)?|succeed(?:ed|s)?|are\s+(?:green|passing))\b/i;
const ALL_PASS_RE = /\b(?:all|every)\s+(?:tests?|specs?)\s+pass\b/i;
const MOD_CLAIM_RE =
  /(?:modif(?:ied|y)|updated?|changed?|edited?|added?\s+to|fixed?\s+in|refactored?|rewrote?|replaced?|removed?\s+(?:from|in)|deleted?\s+(?:from|in))\s+`([a-zA-Z0-9_./~-]+[/][a-zA-Z0-9_./~-]+\.[a-zA-Z]{1,8})`/gi;
const SUBAGENT_REFERENCE_RE =
  /\b(sub-?agents?|reviewers?|review(?:ed|s)?\s+(?:by|agent)|delegat(?:e|ed|ion)|spawned\s+agents?|per\s+the\s+review|according\s+to\s+the\s+(?:review|agent)|the\s+agent\s+(?:reported|found|said|confirmed)|its?\s+report)\b/i;
const MAX_CONTINUATIONS = 3;

function freshEvidence(): TurnEvidence {
  return {
    askedUser: false,
    wroteFiles: false,
    snapshotTags: new Set(),
    subagents: [],
    baselineSha: null,
    baselineDirty: new Set(),
    baselineSnapshots: {},
    baselineError: null,
    repoRoot: null,
    verifyCommand: null,
    verifyError: null,
    preTouch: new Map(),
    warnedRepoRoots: new Set(),
    judgedSubagents: new Set(),
    verifyPassed: false,
    flaggedInline: new Set(),
    hadtoolerror: false,
    interrogations: new Map(),
    hadblockingfailure: false,
    fingerprintFailureLogged: false,
  };
}
function parseEvent<T>(schema: Schema<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
function extractText(content: string | ContentBlock[] | null | undefined): string {
  if (!Array.isArray(content)) return content ?? "";
  return content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}
function extractSnapshotRefs(text: string): Array<{ path: string; tag: string }> {
  const refs: Array<{ path: string; tag: string }> = [];
  SNAPSHOT_TAG_RE.lastIndex = 0;
  for (let match = SNAPSHOT_TAG_RE.exec(text); match; match = SNAPSHOT_TAG_RE.exec(text))
    refs.push({ path: match[1], tag: match[2].toUpperCase() });
  return refs;
}
function extractModClaims(text: string): string[] {
  const paths: string[] = [];
  MOD_CLAIM_RE.lastIndex = 0;
  for (let match = MOD_CLAIM_RE.exec(text); match; match = MOD_CLAIM_RE.exec(text)) paths.push(match[1]);
  return [...new Set(paths)];
}
function claimsTestSuccess(text: string): boolean {
  return TEST_PASS_RE.test(text) || ALL_PASS_RE.test(text);
}
function reliesOnSubagents(text: string): boolean {
  return SUBAGENT_REFERENCE_RE.test(text);
}
function checkCitations(state: RequestState, ev: TurnEvidence): Finding[] {
  const { assistantText, watched } = state;
  const subagents = ev.subagents;
  const failures: Finding[] = [];
  const isChanged = makeClaimMatcher(state.changedFiles, ev.repoRoot, state.cwd);
  // git mode judges every claim; no-git mode judges only the files it watched.
  const canJudge = (claim: string): boolean => watched === null || watched.has(normalizePath(claim));
  for (const claimed of extractModClaims(assistantText))
    if (canJudge(claimed) && !isChanged(claimed))
      failures.push({
        gate: "citation",
        rule: "fabricated_modification",
        detail: `assistant text claims modification of \`${claimed}\` but git diff does not include this file. either make the change or remove the claim.`,
      });
  if (claimsTestSuccess(assistantText) && !ev.verifyPassed)
    failures.push({
      gate: "citation",
      rule: "unverified_test_claim",
      detail:
        "assistant text claims tests passed, but the gate did not verify that claim. only the gate's own run of the configured verify command counts. configure it with /gates-verify, or remove the claim.",
    });
  if (reliesOnSubagents(assistantText))
    for (let index = 0; index < subagents.length; index++) {
      const subagent = subagents[index];
      if (!subagent.report) continue;
      const seen = hashContent(`${subagent.id}\n${subagent.report}`);
      if (ev.judgedSubagents.has(seen)) continue;
      ev.judgedSubagents.add(seen);
      const manifest = subagent.manifest;
      const contradicts = extractModClaims(subagent.report).some((claim) => canJudge(claim) && !isChanged(claim));
      if (manifest === null)
        failures.push({
          gate: "citation",
          rule: "subagent_missing_manifest",
          severity: contradicts ? "block" : "warn",
          detail: `subagent #${index + 1} returned no manifest. it must report the files it changed — either the ${MANIFEST_OPEN}…${MANIFEST_CLOSE} block, or a JSON \`${MANIFEST_JSON_KEYS.join("`/`")}\` field (empty if it changed none). verify its work yourself before repeating its claims.`,
        });
      else
        for (const claimed of manifest)
          if (canJudge(claimed) && !isChanged(claimed))
            failures.push({
              gate: "citation",
              rule: "subagent_manifest_mismatch",
              detail: `subagent #${index + 1} listed \`${claimed}\` in its manifest but the diff does not include that file.`,
            });
      for (const claimed of extractModClaims(subagent.report))
        if (canJudge(claimed) && !isChanged(claimed))
          failures.push({
            gate: "citation",
            rule: "subagent_fabricated_modification",
            detail: `subagent #${index + 1} claimed modification of \`${claimed}\` but the diff does not include this file.`,
          });
      if (claimsTestSuccess(subagent.report) && !ev.verifyPassed)
        failures.push({
          gate: "citation",
          rule: "subagent_unverified_test",
          detail: `subagent #${index + 1} claims tests passed, but the gate did not verify that claim. only the parent gate's own run of the configured verify command counts. configure it with /gates-verify, or do not repeat the claim.`,
        });
    }
  for (const ref of extractSnapshotRefs(assistantText))
    if (!ev.snapshotTags.has(ref.tag))
      failures.push({
        gate: "citation",
        rule: "ungrounded_snapshot_tag",
        detail: `assistant text references snapshot tag [${ref.path}#${ref.tag}] but this tag was not returned by any read/edit tool call this turn.`,
      });
  return failures;
}
function noGitDiff(snapshots: TurnEvidence["preTouch"], cwd: string): DiffEvidence {
  const changed = new Set<string>();
  const added: AddedMap = new Map();
  for (const [path, before] of snapshots) {
    if (before !== null && typeof before !== "string")
      throw new Error(`first-touch snapshot for ${path} was unreadable: ${String(before.error)}`);
    const abs = isAbsolute(path) ? path : resolvePath(cwd, path);
    const after = readSnapshot(abs);
    if (after === null) continue;
    if (before === null) {
      changed.add(path);
      for (const [key, lines] of contentToAdded(path, after)) added.set(key, lines);
      continue;
    }
    if (hashContent(before) === hashContent(after)) continue;
    changed.add(path);
    for (const [key, lines] of diffByLineSet(path, before, after)) added.set(key, lines);
  }
  return { changed, added };
}
function existingDirectory(path: string): string | null {
  let candidate = path;
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
  try {
    return statSync(candidate).isDirectory() ? candidate : dirname(candidate);
  } catch {
    return null;
  }
}
function repositoryCandidates(input: ToolInput, cwd: string): string[] {
  const declaredCwd = input.cwd ? existingDirectory(resolvePath(cwd, input.cwd)) : null;
  const inputPath = input.path
    ? existingDirectory(isAbsolute(input.path) ? input.path : resolvePath(declaredCwd ?? cwd, input.path))
    : null;
  const inputPaths =
    input.paths
      ?.map((path) => existingDirectory(isAbsolute(path) ? path : resolvePath(declaredCwd ?? cwd, path)))
      .filter((path): path is string => path !== null) ?? [];
  return [
    ...new Set(
      [declaredCwd, inputPath, ...inputPaths, existingDirectory(cwd)].filter((path): path is string => path !== null),
    ),
  ];
}
function inlineAdditions(toolName: string, path: string, input: ToolInput, details?: ToolDetails): AddedMap | null {
  if (!path) return null;
  if (toolName === "edit") {
    if (details?.diff) {
      const added: AddedMap = new Map();
      parseDiffAdditions(details.diff, added, path);
      return added;
    }
    return input.newText !== undefined ? contentToAdded(path, input.newText) : null;
  }
  return input.content !== undefined ? contentToAdded(path, input.content) : null;
}
function getLastAssistantText(ctx: ExtensionContext): string | null {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "message" && entry.message.role === "assistant") return extractText(entry.message.content);
  }
  return null;
}
function canSkipUserQuestion(askedUser: boolean, changedCount: number, journalRecovery: string | null): boolean {
  return askedUser && changedCount === 0 && !journalRecovery;
}
let unknownStateSequence = 0;
function unknownState(): string {
  return `unknown:${Date.now()}:${unknownStateSequence++}`;
}
const COMMAND_OUTPUT_LIMIT = 64 * 1024;
function appendCommandTail(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= COMMAND_OUTPUT_LIMIT) return Buffer.from(chunk.subarray(-COMMAND_OUTPUT_LIMIT));
  return Buffer.concat([previous.subarray(Math.max(0, previous.length + chunk.length - COMMAND_OUTPUT_LIMIT)), chunk]);
}
function parseGateCommand(command: string): { argv: string[] } | { refusal: string } {
  const text = command.trim();
  if (!text)
    return { refusal: "gate commands run without a shell as one program with plain arguments; name a program, script, or package script." };

  const argv = text.split(/\s+/);
  const program = argv[0];
  const token = program.slice(program.lastIndexOf("/") + 1) === "cd"
    ? program
    : argv.find((arg) => /[|&;<>()$`\\"'*~]/.test(arg));
  const syntax = token ? JSON.stringify(token) : /[\r\n\u2028\u2029]/.test(text) ? "a line break" : null;
  if (syntax)
    return { refusal: `gate commands run without a shell as one program with plain arguments; ${syntax} needs a shell, so put those steps in a script or a package script and name it here.` };
  return { argv };
}
/**
 * @cc [label:architecture] gate.command-process-boundary
 * Gate commands run in detached POSIX process groups; a timed-out group is killed and reaped before a decision returns.
 * Output capture is capped at 64 KiB per stream, so verbosity cannot turn a successful exit into failure.
 */
function runGateCommand(cwd: string, argv: string[]): Promise<{ passed: boolean; stdout: string; output: string }> {
  const { promise, resolve } = Promise.withResolvers<{ passed: boolean; stdout: string; output: string }>();
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    resolve({ passed: false, stdout: "", output: String(error) });
    return promise;
  }
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let failure: string | null = null;
  child.stdout.on("data", (chunk: Buffer) => { stdout = appendCommandTail(stdout, chunk); });
  child.stderr.on("data", (chunk: Buffer) => { stderr = appendCommandTail(stderr, chunk); });
  child.once("error", (error) => { failure = error.message; });
  const timer = setTimeout(() => {
    failure = "command timed out after 15 minutes";
    if (child.pid)
      try { process.kill(-child.pid, "SIGKILL"); }
      catch { child.kill("SIGKILL"); }
  }, 15 * 60 * 1000);
  child.once("close", (code, signal) => {
    clearTimeout(timer);
    const stdoutText = stdout.toString("utf-8");
    resolve({
      passed: code === 0 && failure === null,
      stdout: stdoutText,
      output: `${stdoutText}${stderr.toString("utf-8")}`.trim() || failure || `command exited with ${signal ?? code}`,
    });
  });
  return promise;
}
/**
 * @cc [label:security] gate.verify-request-root
 * The verifier is selected for the request's Git common directory when its root is bound.
 * It starts directly in that root; no shell operator can redirect it or mask its exit status.
 * It is still trusted to test that root, since it can change directories or take flags such as -C.
 */
async function runVerifyGate(cwd: string, command: string): Promise<Finding | null> {
  const parsed = parseGateCommand(command);
  if ("refusal" in parsed)
    return {
      gate: "verify",
      rule: "verify_failed",
      detail: `configured verify command ${JSON.stringify(command)}: ${parsed.refusal}`,
    };
  const result = await runGateCommand(cwd, parsed.argv);
  if (result.passed) return null;
  return {
    gate: "verify",
    rule: "verify_failed",
    detail: `\`${command}\` exited non-zero. the change is not verified. fix the failure, do not weaken the test.\n   last output:\n   ${result.output.split("\n").slice(-20).join("\n   ")}`,
  };
}
function complexityOutput(output: string): string | null {
  const text = output.trim();
  if (!text) return null;
  try {
    const reports = JSON.parse(text);
    if (Array.isArray(reports)) {
      const findings: string[] = [];
      for (const report of reports)
        for (const message of report.messages ?? []) {
          const path = report.filePath || report.file || "changed file";
          const detail = message.message || "complexity threshold exceeded";
          const line = Number.isInteger(message.line) ? `:${message.line}` : "";
          const score = String(detail).match(/\bcomplexity(?:\s+of|:)\s+(\d+)/i)?.[1];
          findings.push(`${path}${line}: ${score ? `complexity ${score}; ` : ""}${detail}`);
        }
      return findings.length ? findings.slice(-20).join("\n") : null;
    }
  } catch {
    return text.split("\n").slice(-20).join("\n");
  }
  return text.split("\n").slice(-20).join("\n");
}
async function runComplexityGate(cwd: string, command: string, changedFiles: Set<string>): Promise<Finding | null> {
  if (!changedFiles.size) return null;
  const parsed = parseGateCommand(command);
  if ("refusal" in parsed)
    return {
      gate: "risk",
      rule: "complexity_failed",
      severity: "warn",
      detail: `configured complexity command ${JSON.stringify(command)}: ${parsed.refusal}`,
    };
  for (const path of [...changedFiles].sort()) parsed.argv.push(path);
  const result = await runGateCommand(cwd, parsed.argv);
  const detail = complexityOutput(result.passed ? result.stdout : result.output);
  if (!result.passed)
    return {
      gate: "risk",
      rule: "complexity_failed",
      severity: "warn",
      detail: `complexity linter could not complete for changed files:\n   ${(detail ?? "linter failed without output").replace(/\n/g, "\n   ")}`,
    };
  return detail
    ? {
      gate: "risk",
      rule: "complexity_failed",
      severity: "warn",
      detail: `complexity linter reported findings for changed files:\n   ${detail.replace(/\n/g, "\n   ")}`,
    }
    : null;
}
function runCommitGate(cwd: string): Finding | null {
  let dirty: string;
  try {
    dirty = execSync(COMMIT_CLEAN_CMD, {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      encoding: "utf-8",
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    return {
      gate: "commit",
      rule: "scope_unavailable",
      detail: `the working tree's commit state could not be read: ${String(error)}`,
    };
  }
  return dirty
    ? {
      gate: "commit",
      rule: "uncommitted_changes",
      detail: `the working tree still carries uncommitted changes to tracked files. commit this unit of work before yielding (one logical change = one commit).\n   ${dirty.split("\n").slice(0, 20).join("\n   ")}`,
    }
    : null;
}
function formatFailures(failures: Finding[]): string {
  return `[GATE CHECKER — deterministic post-turn gate]\n\nthe following machine-checked gates failed:\n\n${failures.map((failure, index) => `${index + 1}. ${failure.gate}/${failure.rule}\n   ${failure.detail}`).join("\n\n")}\n\nthese are deterministic checks, not model judgment. fix each failure before yielding. do not repeat the same response.`;
}
const GATE_NUDGE = [
  "[GATE CHECKER] your report MUST end with this exact block, listing every file you changed, one path per line:",
  MANIFEST_OPEN,
  "path/to/file.ts",
  MANIFEST_CLOSE,
  "If you changed no files, emit the block empty — that is a valid answer. The listed paths are checked against the real diff, so list exactly what you changed: no more, no less.",
  `If your output is JSON, put the same list in a ${MANIFEST_JSON_KEYS.join("/")} field instead — an empty array is the valid answer for a read-only task.`,
  "",
  `Also: (1) do not leave forbidden markers (${"TO" + "DO"}: implement, ${"FIX" + "ME"}:, ${"Not" + "ImplementedError"}, unfinished comments) in lines you add; (2) do not claim test results you did not produce — the bash log is checked; (3) if you commit, use the git-commit skill script, not raw git commit.`,
  "",
  '(4) optional: log friction by writing JSON args (your assigned id, goal, complaint, type, severity, evidence) to `xd://record_frustration` — papercuts count even when nothing failed: confusing docs, dead ends, awkward tool output. use type "none" only when the whole session was friction-free; it requires complaint "none" and severity "low".',
  "",
].join("\n");

/**
 * @cc [label:product] gate.user-prompt-boundary
 * Only forced continuations share request evidence. A non-slash interactive/RPC prompt submitted while idle supersedes
 * an open continuation chain before the next agent_start; steering input during a run does not.
 * Gate subprocess results from superseded requests cannot settle or journal a later request.
 */
export default function gateChecker(pi: ExtensionAPI): void {
  // ui, ledger, config and diagnostic-entry failures go to the omp log: they never interrupt a gate transition.
  const logFailure = (what: string, error: unknown): void => pi.logger.warn(`gate-checker: ${what}`, { error: String(error) });
  let evidence = freshEvidence();
  const treeStateKey = (cwd: string): string => {
    const { baselineSha, preTouch } = evidence;
    if (baselineSha) {
      // hash the current content of every path changed since the baseline, so committing the work keeps the same key.
      try {
        const git = (args: string[], input?: string): string =>
          execFileSync("git", args, {
            cwd,
            input,
            env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
            encoding: "utf-8",
            timeout: 5000,
            maxBuffer: 8 * 1024 * 1024,
            stdio: ["pipe", "pipe", "pipe"],
          });
        const list = (args: string[]): string[] => git(args).split("\0").filter(Boolean);
        const paths = [
          ...new Set([
            ...list(["diff", "--name-only", "-z", baselineSha]),
            ...list(["ls-files", "-o", "--exclude-standard", "-z"]),
          ]),
        ].sort();
        const files = paths.filter((path) => statSync(resolvePath(cwd, path), { throwIfNoEntry: false })?.isFile());
        const hashes = files.length ? git(["hash-object", "--stdin-paths"], files.join("\n")).trim().split("\n") : [];
        const hashOf = new Map(files.map((path, index) => [path, hashes[index]]));
        return hashContent(paths.map((path) => `${path}:${hashOf.get(path) ?? "absent"}`).join("\n"));
      } catch (error) {
        if (!evidence.fingerprintFailureLogged) {
          evidence.fingerprintFailureLogged = true;
          logFailure(`git tree could not be fingerprinted in ${cwd}`, error);
        }
        return unknownState();
      }
    }
    const parts = [...preTouch.keys()]
      .sort()
      .map((path) => `${path}:${hashContent(readSnapshot(isAbsolute(path) ? path : resolvePath(cwd, path)) ?? "")}`);
    return parts.length ? hashContent(parts.join("\n")) : unknownState();
  };
  let continuationCount = 0;
  // an unreadable config file keeps the gate armed on the environment or default level and shows in the status.
  let configUnreadable = false;
  let config: GateConfig;
  try {
    config = loadConfig();
  } catch (error) {
    configUnreadable = true;
    logFailure(`config ${configPath()} could not be read; using the environment or default level`, error);
    config = environmentConfig();
  }
  let records: ReplayRecord[] = [];
  try {
    records = readRecords();
  } catch (error) {
    logFailure("replay records could not be read; families graded block will warn", error);
  }
  let currentRuleHashes = new Map<string, string>();
  try {
    currentRuleHashes = ruleHashes();
  } catch (error) {
    records = [];
    logFailure("replay rule hashes could not be read; families graded block will warn", error);
  }
  let policy: Policy = policyFor(config.level);
  let unprovenFamilies = unproven(policy, records, currentRuleHashes);
  let verifyCache: { key: string } | null = null;
  let lastBlockingKey: string | null = null;
  let requestId: string | null = null;
  let sessionId: string | null = null;
  const rememberSessionId = (context: ExtensionContext): string | null => {
    try {
      const current = context.sessionManager.getSessionId();
      sessionId = current.trim() ? current : null;
    } catch (error) {
      sessionId = null;
      logFailure("session id could not be read", error);
    }
    return sessionId;
  };
  let journalRecovery: string | null = null;
  const commitRoutingEnabled = existsSync(
    resolvePath(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"), "skills/git-commit/SKILL.md"),
  );
  /**
   * @cc [label:product] gate.ledger-envelope
   * Attribute every extension row to the observing session and its open request; payload identities are retained
   * as holder_request_id and holder_session_id. "unknown" means there was no host session id to join.
   */
  const record = (event: string, fields: Record<string, unknown>): void => {
    try {
      const row: Record<string, unknown> & LedgerEnvelope = {
        ...fields,
        ...(Object.hasOwn(fields, "request_id") ? { holder_request_id: fields.request_id } : {}),
        ...(Object.hasOwn(fields, "session_id") ? { holder_session_id: fields.session_id } : {}),
        request_id: requestId,
        session_id: sessionId ?? "unknown",
      };
      ledger.append(event, row);
    } catch (error) {
      logFailure(`ledger append failed for ${event}`, error);
    }
  };
  const setStatus = (context: ExtensionContext, text: string): void => {
    try {
      context.ui.setStatus("gate", text);
    } catch (error) {
      logFailure("status update failed", error);
    }
  };
  const notify = (context: ExtensionContext, message: string, level: "info" | "warning" | "error"): void => {
    try {
      context.ui.notify(message, level);
    } catch (error) {
      logFailure("notification failed", error);
    }
  };
  const mutationLease = createMutationLease(pi, {
    enabled: () => policy.enabled,
    requestId: () => requestId,
    repoRoot: () => evidence.repoRoot,
    record,
  });
  const taskItemSchema = pi.zod.object({
    task: pi.zod.string().optional(),
    context: pi.zod.string().optional(),
  });
  const toolInputSchema = pi.zod.object({
    cwd: pi.zod.string().optional(),
    path: pi.zod.string().optional(),
    paths: pi.zod.array(pi.zod.string()).optional(),
    content: pi.zod.string().optional(),
    newText: pi.zod.string().optional(),
    input: pi.zod.string().optional(),
    _input: pi.zod.string().optional(),
    command: pi.zod.string().optional(),
    task: pi.zod.string().optional(),
    context: pi.zod.string().optional(),
    tasks: pi.zod.array(taskItemSchema).optional(),
  });
  const toolCallSchema = pi.zod.object({
    toolName: pi.zod.string(),
    toolCallId: pi.zod.string(),
    input: toolInputSchema,
    sessionId: pi.zod.string().optional(),
  });
  // results mix text with image and other blocks; one non-text block must not reject the whole event.
  const contentSchema = pi.zod.union([
    pi.zod.string(),
    pi.zod.array(pi.zod.object({ type: pi.zod.string(), text: pi.zod.string().optional() })),
  ]);
  const booleanSchema = pi.zod.union([pi.zod.literal(true), pi.zod.literal(false)]);
  const manifestDataSchema = pi.zod.object({
    changed: pi.zod.array(pi.zod.string()).optional(),
    changedFiles: pi.zod.array(pi.zod.string()).optional(),
    changed_files: pi.zod.array(pi.zod.string()).optional(),
    manifest: pi.zod.array(pi.zod.string()).optional(),
  });
  const resultItemSchema = pi.zod.object({
    id: pi.zod.string(),
    output: pi.zod.string().optional(),
    structuredOutput: pi.zod.object({ data: manifestDataSchema.optional() }).optional(),
  });
  const detailsSchema = pi.zod.object({
    diff: pi.zod.string().optional(),
    results: pi.zod.array(resultItemSchema).optional(),
  });
  const toolResultSchema = pi.zod.object({
    toolName: pi.zod.string(),
    toolCallId: pi.zod.string(),
    input: toolInputSchema,
    content: contentSchema,
    details: detailsSchema.optional(),
    isError: booleanSchema,
  });
  const toolEndSchema = pi.zod.object({ toolCallId: pi.zod.string(), isError: booleanSchema });
  const lifecycleSchema = pi.zod.object({
    id: pi.zod.string(),
    status: pi.zod.string().optional(),
    sessionFile: pi.zod.string().optional(),
  });
  const subagentEventSchema = pi.zod.object({
    id: pi.zod.string(),
    event: pi.zod.object({
      type: pi.zod.string(),
      message: pi.zod.object({ role: pi.zod.string(), content: contentSchema }),
    }),
  });
  const agentEndSchema = pi.zod.object({ willContinue: pi.zod.literal(true).optional() });
  const eventSchema = pi.zod.object({ stop_hook_active: booleanSchema.optional() });
  const inputSchema = pi.zod.object({
    text: pi.zod.string(),
    source: pi.zod.union([pi.zod.literal("interactive"), pi.zod.literal("rpc")]),
  });
  const verifyForRoot = (root: string | null): { command: string | null; error: string | null } => {
    if (root === null) return { command: null, error: null };
    try {
      return { command: verifyFor(config, identity(root).common_dir), error: null };
    } catch (error) {
      logFailure(`verify command could not be resolved for ${root}`, error);
      return { command: null, error: String(error) };
    }
  };
  const policyFingerprint = (verifyCommand: string | null, verifyError: string | null): string =>
    hashContent(`${config.level}\n${verifyError === null ? (verifyCommand ?? "") : "\0unresolved"}\n${config.complexityCmd ?? ""}`);
  const appendJournal = (kind: string, fields: JournalFields = {}): void => {
    if (!requestId) return;
    try {
      pi.appendEntry(journal_type, {
        version: journal_version,
        kind,
        request_id: requestId,
        ...fields,
        ts: Date.now(),
      });
    } catch (error) {
      journalRecovery = `gate journal could not record ${kind}: ${String(error)}`;
    }
  };
  const baselineSnapshotHash = (): string | null => {
    if (!requestId || !evidence.repoRoot || evidence.baselineSha === null) return null;
    try {
      return putbaselineblob(evidence.repoRoot, requestId, evidence.baselineSnapshots);
    } catch (error) {
      evidence.baselineError ??= String(error);
      return null;
    }
  };
  const bindRepository = (input: ToolInput, context: ExtensionContext): void => {
    if (!requestId || evidence.baselineSha !== null || evidence.baselineError !== null) return;
    for (const candidate of repositoryCandidates(input, context.cwd)) {
      const baseline = capturebaseline(candidate, requestId);
      if (baseline.sha === null || baseline.repo_root === null) {
        if (baseline.error) logFailure(`repository binding skipped ${candidate}`, baseline.error);
        continue;
      }
      evidence.baselineSha = baseline.sha;
      evidence.baselineDirty = baseline.dirty;
      evidence.baselineSnapshots = baseline.snapshots;
      evidence.baselineError = baseline.error;
      evidence.repoRoot = baseline.repo_root;
      const verify = verifyForRoot(baseline.repo_root);
      evidence.verifyCommand = verify.command;
      evidence.verifyError = verify.error;
      appendJournal("repository_bound", {
        repo_root: baseline.repo_root,
        baseline_sha: baseline.sha,
        baseline_dirty: [...baseline.dirty].sort(),
        baseline_snapshots_hash: baselineSnapshotHash(),
        policy_fingerprint: policyFingerprint(evidence.verifyCommand, evidence.verifyError),
      });
      setStatus(context, armingStatus());
      return;
    }
  };
  const reportRepositoryLimit = (input: ToolInput, context: ExtensionContext): void => {
    if (!evidence.repoRoot || (!input.cwd && !input.path && !input.paths)) return;
    for (const candidate of repositoryCandidates(input, context.cwd)) {
      let root: string | null;
      try {
        root = reporoot(candidate);
      } catch (error) {
        logFailure(`repository limit check failed for ${candidate}`, error);
        continue;
      }
      if (!root || root === evidence.repoRoot || evidence.warnedRepoRoots.has(root)) continue;
      evidence.warnedRepoRoots.add(root);
      try {
        pi.appendEntry("omp.gate-checker.repository-limit", {
          authoritative_root: evidence.repoRoot,
          ignored_root: root,
          ts: Date.now(),
        });
      } catch (error) {
        logFailure("repository limit entry failed", error);
      }
    }
  };
  const removeRequestBlobs = (root: string | null, id: string | null): void => {
    if (!root || !id) return;
    try {
      removebaselineblobs(root, id);
    } catch (error) {
      logFailure(`baseline blob cleanup failed for request ${id}`, error);
    }
  };
  const restoreJournal = (context: ExtensionContext): string | null | undefined => {
    mutationLease.releaseAll("journal_restore");
    const priorSessionId = sessionId;
    const priorRoot = evidence.repoRoot;
    rememberSessionId(context);
    let cwdRoot: string | null | undefined;
    let unrestorable: string | null = null;
    try {
      cwdRoot = reporoot(context.cwd);
    } catch (error) {
      unrestorable = `the session repository could not be resolved: ${String(error)}`;
      logFailure("the session repository could not be resolved", error);
    }
    const finishRestore = (): string | null | undefined => {
      mutationLease.releaseStaleSession(priorRoot ?? cwdRoot ?? null, context.sessionManager.getSessionFile(), "journal_restore_stale");
      return cwdRoot;
    };
    const state = journalfrombranch(context.sessionManager.getBranch());
    if (state.status !== "active") {
      if (state.status === "recovery_required" && state.baseline_sha !== null)
        removeRequestBlobs(state.repo_root, state.request_id);
      forgetRequest(state.status === "recovery_required" ? (state.reason ?? "gate journal recovery required") : null);
      if (journalRecovery) setStatus(context, "⚠ gate journal recovery required");
      return finishRestore();
    }
    let snapshots: unknown = null;
    if (state.repo_root && state.request_id && !unrestorable)
      try {
        snapshots = getbaselineblob(state.repo_root, state.request_id, state.baseline_snapshots_hash);
      } catch (error) {
        unrestorable = `the restored request baseline could not be read: ${String(error)}`;
      }
    const sameRequest = priorSessionId === sessionId && requestId === state.request_id && evidence.repoRoot === state.repo_root;
    // A resumed request may have bound a repository other than the session cwd.
    const verify = sameRequest
      ? { command: evidence.verifyCommand, error: evidence.verifyError }
      : verifyForRoot(state.repo_root);
    if (
      unrestorable ||
      (cwdRoot && cwdRoot !== state.repo_root) ||
      state.baseline_sha === null ||
      snapshots === null || typeof snapshots !== "object" || Array.isArray(snapshots) ||
      state.policy_fingerprint !== policyFingerprint(verify.command, verify.error)
    ) {
      if (state.baseline_sha !== null) removeRequestBlobs(state.repo_root, state.request_id);
      forgetRequest(unrestorable ?? "the restored request lacks complete adjudication evidence; start a fresh request");
      setStatus(context, "⚠ stale gate journal closed");
      return finishRestore();
    }
    if (!sameRequest) verifyCache = null;
    requestId = state.request_id;
    continuationCount = state.continuation;
    lastBlockingKey = state.failure_hash;
    if (!sameRequest) evidence = freshEvidence();
    for (const { path, error } of state.unreadable_snapshots) evidence.preTouch.set(path, { error });
    evidence.wroteFiles ||= evidence.preTouch.size > 0;
    evidence.baselineSha = state.baseline_sha;
    evidence.baselineSnapshots = snapshots;
    evidence.baselineDirty = new Set(state.baseline_dirty);
    evidence.repoRoot = state.repo_root;
    evidence.verifyCommand = verify.command;
    evidence.verifyError = verify.error;
    return finishRestore();
  };
  // the one place request state resets; a closed request never leaves a chain count or blocking key behind.
  const forgetRequest = (recovery: string | null): void => {
    evidence = freshEvidence();
    requestId = null;
    verifyCache = null;
    continuationCount = 0;
    lastBlockingKey = null;
    journalRecovery = recovery;
  };
  const terminalJournal = (outcome: string, fields: TerminalFields = {}): void => {
    // only a failed terminal write leaves a recovery behind for the next request.
    journalRecovery = null;
    appendJournal("terminal", { outcome, ...fields });
    if (!journalRecovery) removeRequestBlobs(evidence.repoRoot, requestId);
    mutationLease.releaseAll("terminal_journal");
    forgetRequest(journalRecovery);
  };
  const recordProvenance = (record: SubagentEvidence | null): void => {
    if (record) evidence.subagents = mergeprovenance(evidence.subagents, record);
  };
  const armingStatus = (verifyCommand = requestId ? evidence.verifyCommand : null): string => {
    const bits = [policy.enabled ? `gate: ${config.level}` : "gate: off"];
    if (configUnreadable) bits.push("⚠ config unreadable");
    if (!policy.enabled) return bits.join(" · ");
    if (policy.verify !== "off" && verifyCommand) bits.push(`verify: ${verifyCommand}`);
    if (policy.complexity !== "off" && config.complexityCmd) bits.push(`complexity: ${config.complexityCmd}`);
    if (policy.commit === "block" && !unprovenFamilies.has("commit")) bits.push("commit required");
    return bits.join(" · ");
  };
  const sessionVerify = (cwd: string): string | null => {
    if (!policy.enabled) return null;
    try {
      return verifyForRoot(reporoot(cwd)).command;
    } catch (error) {
      logFailure("the session repository could not be resolved", error);
      return null;
    }
  };
  const levelDescription = (verifyCommand: string | null): string => {
    const pending = unprovenFamilies.size ? `\n  blocks only after replay: ${[...unprovenFamilies].join(", ")}` : "";
    return `${describeLevel(config.level, verifyCommand, config.complexityCmd)}${pending}\nsource: ${configPath()}`;
  };
  const applyLevel = (level: GateConfig["level"], context: ExtensionContext): void => {
    try {
      config = { ...loadConfig(), level };
      configUnreadable = false;
    } catch (error) {
      configUnreadable = true;
      logFailure(`config ${configPath()} could not be read`, error);
      notify(context, `could not change gate level: ${String(error)}`, "error");
      setStatus(context, armingStatus());
      return;
    }
    policy = policyFor(level);
    unprovenFamilies = unproven(policy, records, currentRuleHashes);
    verifyCache = null;
    lastBlockingKey = null;
    try {
      const saved = saveConfig(config);
      if (saved.ok) config.source = "config";
      else notify(context, `could not save gate config: ${saved.error}`, "error");
    } catch (error) {
      notify(context, `could not save gate config: ${String(error)}`, "error");
    }
    const verifyCommand = sessionVerify(context.cwd);
    notify(context, levelDescription(verifyCommand), "info");
    setStatus(context, armingStatus(requestId ? evidence.verifyCommand : verifyCommand));
  };

  pi.registerCommand("gates-engage", {
    description: "show or change the gate engagement level: low, medium, or high",
    getArgumentCompletions: (prefix: string) =>
      LEVELS.filter((level) => level !== "off" && level.startsWith(prefix.trim().toLowerCase())).map((level) => ({
        value: level,
        label: level,
      })),
    handler: async (args, context) => {
      const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!parts.length) {
        notify(context, levelDescription(sessionVerify(context.cwd)), "info");
        return;
      }
      if (parts.length > 1) {
        notify(context, "use /gates-verify to set the repository's verification command", "error");
        return;
      }
      const level = parts[0];
      if (level !== "low" && level !== "medium" && level !== "high") {
        notify(context, `unknown level "${level}". use low, medium, or high. to turn the gates off entirely use /gates-disable.`, "error");
        return;
      }
      applyLevel(level, context);
    },
  });
  pi.registerCommand("gates-disable", {
    description: "turn every gate off",
    handler: async (_args, context) => applyLevel("off", context),
  });
  const verifyDescription = (command: string | null): string =>
    `verify: ${command ?? "no command set for this repository"}\nsource: ${configPath()}`;
  pi.registerCommand("gates-verify", {
    description: "show, set, or clear (off) the verification command for this repository",
    handler: async (args, context) => {
      try {
        const root = reporoot(context.cwd);
        if (root === null) {
          notify(context, "/gates-verify requires a Git work tree", "error");
          return;
        }
        const commonDir = identity(root).common_dir;
        const command = args.trim();
        if (!command) {
          notify(context, verifyDescription(verifyFor(loadConfig(), commonDir)), "info");
          return;
        }
        if (command !== "off") {
          const parsed = parseGateCommand(args);
          if ("refusal" in parsed) {
            notify(context, parsed.refusal, "error");
            return;
          }
        }
        const saved = setVerifyFor(commonDir, command === "off" ? null : args);
        if (!saved.ok) {
          notify(context, `could not save gate config: ${saved.error}`, "error");
          return;
        }
        config.verify = saved.config.verify;
        configUnreadable = false;
        const selected = command === "off" ? null : command;
        notify(context, verifyDescription(selected), "info");
        setStatus(context, armingStatus(requestId ? evidence.verifyCommand : selected));
      } catch (error) {
        logFailure("/gates-verify could not read or update the repository's verify command", error);
        notify(context, `/gates-verify could not read or update the repository's verify command: ${String(error)}`, "error");
      }
    },
  });
  const frustrationSchema = pi.zod.object({
    agent_id: pi.zod.string().describe('your assigned id (e.g. "main" or the subagent id)'),
    primary_goal: pi.zod.string().describe("the goal you were assigned for this request"),
    complaint: pi.zod.string().describe('what went wrong or what blocked you; use "none" with type "none"'),
    type: pi.zod
      .string()
      .describe(`one of ${FIXED_TYPES.join(", ")}, or a type from the repo's .omp/gates-frustrations.json`),
    severity: pi.zod.string().describe(`one of ${FIXED_SEVERITIES.join(", ")}; type "none" requires low`),
    evidence: pi.zod.array(
      pi.zod.union([
        pi.zod.object({ kind: pi.zod.literal("gate"), event_id: pi.zod.string(), rule: pi.zod.string() }),
        pi.zod.object({
          kind: pi.zod.literal("snapshot"),
          path: pi.zod.string(),
          line: pi.zod.number(),
          digest: pi.zod.string(),
          claim: pi.zod.string(),
        }),
        pi.zod.object({
          kind: pi.zod.literal("command"),
          command: pi.zod.string(),
          exit_code: pi.zod.number(),
          output: pi.zod.string(),
        }),
      ]),
    ).min(1),
  });
  pi.registerTool({
    name: "record_frustration",
    label: "record frustration",
    description: "log friction from the current session. papercuts count even when nothing failed.",
    approval: "write",
    parameters: frustrationSchema,
    execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
      const taxonomyRoot = evidence.repoRoot ?? context.cwd;
      const result = validateFrustration(params, {
        repoRoot: taxonomyRoot,
        requestId: requestId ?? undefined,
        cwd: context.cwd,
        sessionFile: context.sessionManager.getSessionFile(),
        sessionId: rememberSessionId(context),
      });
      if (!result.ok) return { isError: true, content: [{ type: "text", text: `validation error: ${result.error}` }] };
      const appended = appendFrustration(result.record, undefined, { repoRoot: taxonomyRoot });
      if (!appended.ok) return { isError: true, content: [{ type: "text", text: `append error: ${appended.error}` }] };
      if (params.type === "none" && (evidence.hadtoolerror || evidence.hadblockingfailure))
        record("clean_under_errors", { agent_id: params.agent_id });
      return { content: [{ type: "text", text: `recorded frustration for ${params.agent_id}: ${params.complaint}` }] };
    },
  });
  const interrogationSchema = pi.zod.object({
    unnecessary: pi.zod.string().describe("what here is unnecessary, overly complicated, or based on weak assumptions"),
    deleted: pi.zod.string().describe("what you deleted entirely. be aggressive"),
    simplified: pi.zod.string().describe("what you simplified once the unnecessary pieces were gone"),
  });
  pi.registerTool({
    name: "interrogate",
    label: "interrogate the build",
    description:
      "answer the three first-principles questions against what you just built. required once per changed generation when the gate reports a trigger.",
    approval: "write",
    parameters: interrogationSchema,
    execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
      let generationHash: string;
      try {
        generationHash = treeStateKey(evidence.repoRoot ?? context.cwd);
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: `interrogation not recorded: could not fingerprint the tree: ${String(error)}` }] };
      }
      if (sessionId === null) rememberSessionId(context);
      evidence.interrogations.set(generationHash, params);
      record("gate_eval", {
        rules: ["interrogate"],
        tree_fingerprint: generationHash,
        ...params,
      });
      appendJournal("verify", {
        verify_id: `interrogate:${generationHash}`,
        outcome: "interrogated",
        tree_fingerprint: generationHash,
        ...params,
      });
      return { content: [{ type: "text", text: `interrogation recorded for generation ${generationHash}` }] };
    },
  });

  const deriveRequestState = (
    context: ExtensionContext,
    assistantText: string,
    failures: Finding[],
  ): RequestState => {
    const cwd = context.cwd;
    const taxonomyRoot = evidence.repoRoot ?? cwd;
    const hasGit = evidence.baselineSha !== null || evidence.baselineError !== null;
    const gitCwd = evidence.repoRoot ?? cwd;
    let changedFiles = new Set<string>();
    let added: AddedMap = new Map();
    let watched: Set<string> | null = null;
    let dayOneTrigger = false;
    let canAdjudicate = true;

    try {
      if (hasGit) {
        if (evidence.baselineError) throw new Error(evidence.baselineError);
        const scope = resolvescope({
          kind: "request",
          request_id: requestId,
          cwd: gitCwd,
          baseline_sha: evidence.baselineSha,
          baseline_dirty: evidence.baselineDirty,
          baseline_snapshots: evidence.baselineSnapshots,
        });
        changedFiles = new Set(scope.files.map((file) => file.path));
        added = new Map(Object.entries(scope.added));
        const external = noGitDiff(evidence.preTouch, cwd);
        for (const path of external.changed) changedFiles.add(path);
        for (const [path, lines] of external.added) added.set(path, lines);
        const risk = auditscope(scope);
        dayOneTrigger =
          scope.files.some((file) => ["added", "renamed", "untracked"].includes(file.type)) ||
          [...external.changed].some((path) => evidence.preTouch.get(path) === null) ||
          risk.findings.some((finding) => finding.id === "risk.dependencies");
        for (const finding of risk.findings) {
          const line = finding.evidence.line ? `:${finding.evidence.line}` : "";
          failures.push({
            gate: "risk",
            rule: finding.id,
            severity: "warn",
            detail: `${finding.evidence.path}${line}: ${finding.evidence.detail} (scope ${scope.digest.slice(0, 12)})`,
          });
        }
      } else {
        const scope = noGitDiff(evidence.preTouch, cwd);
        changedFiles = scope.changed;
        added = scope.added;
        const risk = auditscope({
          files: [...changedFiles].map((path) => ({
            path,
            type: evidence.preTouch.get(path) === null ? "added" : "modified",
          })),
          added: Object.fromEntries(added),
        });
        dayOneTrigger =
          [...changedFiles].some((path) => evidence.preTouch.get(path) === null) ||
          risk.findings.some((finding) => finding.id === "risk.dependencies");
        watched = new Set([...evidence.preTouch.keys()].map(normalizePath));
      }
    } catch (error) {
      canAdjudicate = false;
      failures.push({
        gate: "journal",
        rule: "scope_unavailable",
        detail: `repository scope could not be resolved: ${String(error)}`,
      });
    }
    let markers: string[] = [];
    try {
      markers = loadForbiddenMarkers(taxonomyRoot);
    } catch (error) {
      failures.push({
        gate: "completion",
        rule: "forbidden_marker",
        detail: `forbidden markers could not be loaded: ${String(error)}`,
      });
    }

    return {
      assistantText,
      cwd,
      taxonomyRoot,
      hasGit,
      gitCwd,
      markers,
      changedFiles,
      added,
      watched,
      dayOneTrigger,
      canAdjudicate,
      changedCount: canAdjudicate ? changedFiles.size : 0,
    };
  };

  const collectDeliveryFailures = async (context: ExtensionContext, state: RequestState, failures: Finding[]): Promise<void> => {
    const evaluatedRequestId = requestId;
    evidence.verifyPassed = false;
    let conditions: RegExp[] | undefined;
    for (const [path, lines] of state.added) {
      if (!lines.length) continue;
      if (conditions === undefined) {
        try {
          conditions = homePathConditions();
        } catch (error) {
          failures.push({
            gate: "completion",
            rule: "no-absolute-home-path",
            detail: `home-path conditions could not be loaded: ${String(error)}`,
          });
          break;
        }
      }
      for (const line of lines) {
        for (const condition of conditions) {
          if (condition.test(line.text)) {
            failures.push({
              gate: "completion",
              rule: "no-absolute-home-path",
              detail: `${path} line ${line.line}: added line contains an absolute home path; use a relative path, environment variable or configuration`,
            });
          }
        }
      }
    }

    if (!state.canAdjudicate) return;
    const hasChanges = state.changedCount > 0;
    if (hasChanges && state.dayOneTrigger) {
      const generationHash = treeStateKey(state.gitCwd);
      if (!evidence.interrogations.has(generationHash)) {
        failures.push({
          gate: "completion",
          rule: "missing_interrogation",
          detail: `changed generation ${generationHash} requires one interrogate call (write the three answers as JSON to xd://interrogate); answer all three first-principles questions before yielding.`,
        });
      }
    }

    const { verifyCommand, verifyError } = evidence;
    const verifyDue = hasChanges || claimsTestSuccess(state.assistantText) ||
      evidence.subagents.some(({ report }) => claimsTestSuccess(report));
    if (evaluatedRequestId && policy.verify !== "off" && verifyDue && verifyError !== null) {
      failures.push({
        gate: "verify",
        rule: "verify_failed",
        detail: `verify command could not be resolved: ${verifyError}`,
      });
    } else if (evaluatedRequestId && policy.verify !== "off" && verifyCommand && verifyDue) {
      const key = treeStateKey(state.gitCwd);
      if (!verifyCache || verifyCache.key !== key) {
        setStatus(context, `running verify: ${verifyCommand}`);
        let failure = await runVerifyGate(state.gitCwd, verifyCommand);
        if (requestId !== evaluatedRequestId) return;
        if (!failure && treeStateKey(state.gitCwd) !== key)
          failure = {
            gate: "verify",
            rule: "verify_failed",
            detail: `\`${verifyCommand}\` did not verify an unchanged tree. make sure the verify command leaves files unchanged and the tree can be fingerprinted.`,
          };
        const receipt: VerifyReceipt = {
          verify_id: randomUUID(),
          root: state.gitCwd,
          tree_key: key,
          command: verifyCommand,
          passed: failure === null,
        };
        verifyCache = receipt.passed ? { key } : null;
        evidence.verifyPassed = receipt.passed;
        if (failure) failures.push(failure);
        const outcome = receipt.passed ? "passed" : "failed";
        appendJournal("verify", { ...receipt, outcome });
        record("gate_eval", { ...receipt, outcome, rules: [receipt.passed ? "verify_passed" : "verify_failed"] });
      } else {
        evidence.verifyPassed = true;
      }
    } else if (hasChanges && policy.verify === "block" && !verifyCommand) {
      failures.push({
        gate: "verify",
        rule: "no_test_run",
        detail: `changed ${state.changedCount} files, but this level requires a configured verify command. configure the repository with /gates-verify.`,
      });
    }

    if (hasChanges) {
      if (policy.complexity !== "off" && config.complexityCmd) {
        setStatus(context, `running complexity: ${config.complexityCmd}`);
        const failure = await runComplexityGate(state.gitCwd, config.complexityCmd, state.changedFiles);
        if (requestId !== evaluatedRequestId) return;
        if (evidence.verifyPassed)
          evidence.verifyPassed = verifyCache?.key === treeStateKey(state.gitCwd);
        if (failure) failures.push(failure);
      }
      if (policy.commit !== "off" && state.hasGit) {
        const failure = runCommitGate(state.gitCwd);
        if (failure) failures.push(failure);
      }
    }

    failures.push(...checkCitations(state, evidence), ...checkAddedLines(state.added, state.markers));
  };

  const settleRequest = (
    context: ExtensionContext,
    state: RequestState,
    failures: Finding[],
  ): Continuation | void => {
    const settlement = settle(failures, policy, records, currentRuleHashes);
    const { blocking, unsettled: warnings } = settlement;
    const options = { hasGit: state.hasGit, continuationCount, maxContinuations: MAX_CONTINUATIONS };

    if (warnings.length) {
      record("gate_eval", {
        rules: warnings.map((failure) => failure.rule),
        failures: warnings.map((failure) => ({ rule: failure.rule, detail: failure.detail })),
        severity: "warn",
        forced: false,
        hasGit: state.hasGit,
        cwd: state.cwd,
      });
      notify(context, `gate checker: ${warnings.length} warning(s) — ${warnings.map((failure) => failure.rule).join(", ")}`, "info");
    }

    const blockingKey = blocking.length
      ? hashContent(
        blocking
          .map((failure) => `${failure.rule}::${failure.detail}`)
          .sort()
          .join("\n"),
      )
      : null;
    if (blockingKey && continuationCount > 0 && blockingKey === lastBlockingKey) {
      const rules = [...new Set(blocking.map((failure) => failure.rule))].join(", ");
      notify(context, `gate checker: ${blocking.length} failure(s) unchanged after a retry — releasing. rules: ${rules}`, "warning");
      setStatus(context, statusText(release(settlement), { ...options, releaseReason: "stalemate" }));
      record("chain_end", {
        outcome: "released_with_failures",
        release_reason: "stalemate",
        continuations: continuationCount,
        rules: blocking.map((failure) => failure.rule),
        failures: blocking.map((failure) => ({ rule: failure.rule, detail: failure.detail })),
        hasGit: state.hasGit,
        cwd: state.cwd,
      });
      terminalJournal("released_with_failures", { release_reason: "stalemate" });
      return;
    }
    lastBlockingKey = blockingKey;

    if (settlement.state !== "contradicted") {
      setStatus(context, statusText(settlement, options));
      if (continuationCount > 0) {
        record("chain_end", {
          outcome: "resolved",
          continuations: continuationCount,
          hasGit: state.hasGit,
          cwd: state.cwd,
        });
      }
      terminalJournal(settlement.state === "unknown" ? "passed_with_warnings" : "passed");
      return;
    }

    evidence.hadblockingfailure = true;
    const rules = blocking.map((failure) => failure.rule);
    continuationCount++;
    record("gate_eval", {
      rules,
      failures: blocking.map((failure) => ({ rule: failure.rule, detail: failure.detail })),
      continuationCount,
      forced: continuationCount <= MAX_CONTINUATIONS,
      hasGit: state.hasGit,
      cwd: state.cwd,
      subagents: evidence.subagents.length,
    });
    appendJournal("continuation", { continuation: continuationCount, failure_hash: blockingKey });

    if (continuationCount > MAX_CONTINUATIONS) {
      notify(
        context,
        `gate checker: ${blocking.length} unresolved failure(s) after ${continuationCount} continuations — review manually`,
        "warning",
      );
      setStatus(context, statusText(release(settlement), { ...options, continuationCount, releaseReason: "continuation_cap" }));
      record("chain_end", {
        outcome: "released_with_failures",
        release_reason: "continuation_cap",
        continuations: continuationCount,
        rules,
        failures: blocking.map((failure) => ({ rule: failure.rule, detail: failure.detail })),
        hasGit: state.hasGit,
        cwd: state.cwd,
      });
      terminalJournal("released_with_failures", { release_reason: "continuation_cap" });
      return;
    }

    setStatus(context, statusText(settlement, { ...options, continuationCount }));
    return { continue: true, additionalContext: formatFailures(blocking) };
  };

  const completionDecision = async (context: ExtensionContext): Promise<Continuation | void> => {
    const evaluatedRequestId = requestId;
    if (!policy.enabled) {
      terminalJournal("skipped_disabled");
      return;
    }
    const assistantText = getLastAssistantText(context) ?? "";
    const mutated = evidence.wroteFiles || evidence.hadtoolerror;
    if (!assistantText && !evidence.askedUser && !journalRecovery && !mutated) {
      terminalJournal("skipped_no_assistant_text");
      return;
    }

    const failures: Finding[] = [];
    if (journalRecovery) {
      failures.push({ gate: "journal", rule: "recovery_required", detail: journalRecovery });
    }
    const state = deriveRequestState(context, assistantText, failures);
    try {
      await collectDeliveryFailures(context, state, failures);
    } catch (error) {
      state.canAdjudicate = false;
      failures.push({
        gate: "journal",
        rule: "scope_unavailable",
        detail: `delivery evidence could not be read: ${String(error)}`,
      });
    }
    if (requestId !== evaluatedRequestId) return;
    if (
      state.canAdjudicate &&
      canSkipUserQuestion(evidence.askedUser, state.changedCount, journalRecovery) &&
      !failures.some(({ rule }) => rule === "no-absolute-home-path")
    ) {
      terminalJournal("skipped_user_question");
      return;
    }
    return settleRequest(context, state, failures);
  };

  const events = pi.events;
  events.on("task:subagent:event", (payload: unknown) => {
    const parsed = parseEvent(subagentEventSchema, payload);
    if (parsed) recordProvenance(provenancefromevent(parsed));
  });
  events.on("task:subagent:lifecycle", (payload: unknown) => {
    const parsed = parseEvent(lifecycleSchema, payload);
    if (parsed?.sessionFile && ["completed", "failed", "aborted"].includes(parsed.status ?? ""))
      mutationLease.releaseStaleSession(evidence.repoRoot, parsed.sessionFile, "child_lifecycle");
  });
  pi.on("agent_end", (event) => {
    const parsed = parseEvent(agentEndSchema, event);
    if (!parsed?.willContinue) mutationLease.releaseAll("agent_end");
  });
  pi.on("session_start", (event, context) => {
    if (!parseEvent(eventSchema, event)) return;
    const cwdRoot = restoreJournal(context);
    const verifyCommand = requestId ? evidence.verifyCommand : policy.enabled ? verifyForRoot(cwdRoot ?? null).command : null;
    let status = armingStatus(verifyCommand);
    if (requestId) status = `${status} · resumed`;
    else if (policy.enabled && cwdRoot === null) status = `${status} · low: no git`;
    setStatus(context, status);
  });
  pi.on("session_branch", (event, context) => {
    if (parseEvent(eventSchema, event)) restoreJournal(context);
  });
  pi.on("session_tree", (event, context) => {
    if (parseEvent(eventSchema, event)) restoreJournal(context);
  });
  pi.on("session_switch", (event, context) => {
    if (!parseEvent(eventSchema, event)) return;
    try {
      restoreJournal(context);
    } catch (error) {
      forgetRequest("gate journal could not be restored after a session switch");
      rememberSessionId(context);
      logFailure("session switch journal restore failed", error);
    }
  });
  pi.on("session_shutdown", (event) => {
    if (parseEvent(eventSchema, event)) mutationLease.releaseAll("session_shutdown");
  });
  /**
   * @cc [label:ceiling] gate.continuation-abandon-inference
   * omp drops a forced-continuation chain without saying so, so a new non-slash prompt typed while idle closes the
   * open chain as superseded; steering messages during a run and slash commands leave the active request alone.
   * until: omp emits an event when a continuation is abandoned.
   */
  pi.on("input", (event, context) => {
    const parsed = parseEvent(inputSchema, event);
    if (!parsed || !requestId || continuationCount === 0 || !context.isIdle() || parsed.text.trimStart().startsWith("/")) return;
    terminalJournal("superseded");
  });
  pi.on("agent_start", (event, context) => {
    if (!parseEvent(eventSchema, event)) return;
    rememberSessionId(context);
    if (continuationCount > 0) return;
    // a request still open here never reached a terminal decision; it ends as superseded before the next starts.
    if (requestId) terminalJournal("superseded");
    else mutationLease.releaseAll("agent_start");
    evidence = freshEvidence();
    requestId = randomUUID();
    const baseline = capturebaseline(context.cwd, requestId);
    evidence.baselineSha = baseline.sha;
    evidence.baselineDirty = baseline.dirty;
    evidence.repoRoot = baseline.repo_root;
    const verify = verifyForRoot(baseline.repo_root);
    evidence.verifyCommand = verify.command;
    evidence.verifyError = verify.error;
    evidence.baselineSnapshots = baseline.snapshots;
    evidence.baselineError = baseline.error;
    appendJournal("request_start", {
      repo_root: baseline.repo_root ?? context.cwd,
      baseline_sha: baseline.sha,
      baseline_dirty: [...baseline.dirty].sort(),
      baseline_snapshots_hash: baselineSnapshotHash(),
      policy_fingerprint: policyFingerprint(evidence.verifyCommand, evidence.verifyError),
    });
    if (baseline.sha === null && baseline.error === null) {
      setStatus(context, `${armingStatus()} · low: no git`);
      record("no_git", { reason: "no-git-repo", cwd: context.cwd });
    } else setStatus(context, armingStatus());
  });
  /**
   * @cc [label:ceiling] gate.child-contract-system-prompt
   * Every sub agent's system prompt carries GATE_NUDGE while the gate is enabled, whatever its task. The contract
   * rides the child's system prompt, not the parent's task arguments: a rewritten argument persists in parent
   * history, the model copies it into later spawns, and it compounds.
   * until: omp can send instructions to child agents only.
   */
  pi.on("before_agent_start", ({ systemPrompt }, context) => {
    if (policy.enabled && context.agent?.kind === "sub") return { systemPrompt: [...systemPrompt, GATE_NUDGE] };
  });
  pi.on("tool_call", async (event, context) => {
    const parsed = parseEvent(toolCallSchema, event);
    if (!parsed) return;
    if (!policy.enabled) return;
    if (sessionId === null) rememberSessionId(context);
    bindRepository(parsed.input, context);
    reportRepositoryLimit(parsed.input, context);
    if (parsed.toolName === "ask") evidence.askedUser = true;
    if ((parsed.toolName === "write" || parsed.toolName === "edit") && parsed.input.path) {
      const declaredCwd = parsed.input.cwd ? resolvePath(context.cwd, parsed.input.cwd) : context.cwd;
      const abs = isAbsolute(parsed.input.path) ? parsed.input.path : resolvePath(declaredCwd, parsed.input.path);
      const outside = evidence.repoRoot !== null && !isInside(evidence.repoRoot, abs);
      const evidencePath = isInside(context.cwd, abs) ? normalizePath(relative(context.cwd, abs)) : abs;
      if ((evidence.baselineSha === null || outside) && !evidence.preTouch.has(evidencePath)) {
        try {
          evidence.preTouch.set(evidencePath, readSnapshot(abs));
        } catch (error) {
          logFailure(`first-touch snapshot could not be read for ${abs}`, error);
          const unreadable = { error: String(error) };
          evidence.preTouch.set(evidencePath, unreadable);
          appendJournal("snapshot_unreadable", { path: evidencePath, ...unreadable });
        }
      }
      evidence.wroteFiles = true;
    }
    // block rather than rewrite: rewriting a shell command changes its meaning (`||`, `-a`, `-F`).
    if (parsed.toolName === "bash" && commitRoutingEnabled && rawCommitIn(parsed.input.command))
      return {
        block: true,
        reason: "raw git commit bypasses the git-commit skill. commit through the eval `commit` namespace instead: `d = await commit.draft()`, then `await d.commit('<type(scope): message>')`.",
      };
    const leaseBlock = await mutationLease.onToolCall(parsed, context);
    if (leaseBlock) return { block: true, reason: leaseBlock };
  });
  pi.on("tool_result", (event, context) => {
    const parsed = parseEvent(toolResultSchema, event);
    if (!parsed) return;
    if (parsed.isError) evidence.hadtoolerror = true;
    if (parsed.toolName === "read" || parsed.toolName === "edit")
      for (const ref of extractSnapshotRefs(extractText(parsed.content))) evidence.snapshotTags.add(ref.tag);
    if (policy.inline && (parsed.toolName === "write" || parsed.toolName === "edit") && !parsed.isError) {
      const path = parsed.input.path ?? "";
      const inline = inlineAdditions(parsed.toolName, path, parsed.input, parsed.details);
      if (inline) {
        if (sessionId === null) rememberSessionId(context);
        let markers: string[];
        try {
          markers = loadForbiddenMarkers(evidence.repoRoot ?? context.cwd);
        } catch (error) {
          logFailure("inline forbidden markers could not be loaded", error);
          return;
        }
        const fresh = checkAddedLines(inline, markers).filter(
          (hit) => !evidence.flaggedInline.has(hit.detail),
        );
        if (fresh.length) {
          for (const hit of fresh) {
            evidence.flaggedInline.add(hit.detail);
            record("inline_flag", { rule: hit.rule, path, detail: hit.detail, tool: parsed.toolName });
          }
          // append to the host's own content so non-text blocks such as images survive the notice.
          return {
            content: [
              ...event.content,
              {
                type: "text",
                text: `\n[GATE CHECKER — inline]\n${fresh.map((hit) => `  • ${hit.detail}`).join("\n")}\nFix this now, while you are in the file. The completion gate checks it again at session stop.`,
              },
            ],
          };
        }
      }
    }
    if (parsed.toolName === "task" && !parsed.isError)
      for (const record of provenancefromdetails(parsed.details)) recordProvenance(record);
  });
  // omp emits tool_execution_end for every prepared call, including denied, blocked, and skipped ones.
  pi.on("tool_execution_end", (event) => {
    const parsed = parseEvent(toolEndSchema, event);
    if (parsed) mutationLease.onToolEnd(parsed);
  });
  pi.on("session_stop", async (event, context) => {
    const parsed = parseEvent(eventSchema, event);
    if (!parsed) return;
    const id = rememberSessionId(context);
    const completion = await completionDecision(context).catch((error) => logFailure("completion decision failed", error));
    if (completion || id === null) return completion;
    const stopContext = { cwd: context.cwd, sessionId: id };
    return (
      (await questionnaireStop(parsed, stopContext).catch((error) => logFailure("questionnaire stop decision failed", error))) ??
      (await omnipotenceStop(parsed, stopContext).catch((error) => logFailure("omnipotence stop decision failed", error)))
    );
  });
}

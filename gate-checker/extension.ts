import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { decideStop, type StopDecision, type StopEvent } from "../stop-slot.ts";
import { isUnknown, textOf } from "./contract.ts";
import type {
  ChangeSet,
  Finding,
  FrustrationInput,
  GateConfig,
  GateModules,
  JournalFields,
  JournalKind,
  LedgerEnvelope,
  Level,
  MutationLease,
  Policy,
  RegisterGates,
  ReplayStanding,
  RiskRule,
  Settlement,
  ToolCall,
  ToolInput,
  ToolResult,
} from "./contract.ts";
import { git } from "./git.ts";
import { type GateHost, lastAssistantText, registerHost } from "./host.ts";

const maxContinuations = 3;
const rawCommitReason =
  "raw git commit bypasses the git-commit skill. commit through the eval `commit` namespace instead: `d = await commit.draft()`, then `await d.commit('<type(scope): message>')`.";

type Continuation = { continue: true; additionalContext: string };
type Verify = { command: string | null; error: string | null };
type ReleaseReason = "stalemate" | "continuation_cap";
/** what the root holds for one request beside the scope and evidence modules; replaced whole on reset. */
type OpenRequest = {
  id: string | null;
  continuationCount: number;
  verifyCache: { key: string } | null;
  lastBlockingKey: string | null;
  repoRoot: string | null;
  /** a baseline was bound, or capturing it at request start failed: judge the request with git. */
  hasGit: boolean;
  verify: Verify;
  warnedRoots: Set<string>;
  hadBlockingFailure: boolean;
  fingerprintFailureLogged: boolean;
};

const freshRequest = (id: string | null = null): OpenRequest => ({
  id,
  continuationCount: 0,
  verifyCache: null,
  lastBlockingKey: null,
  repoRoot: null,
  hasGit: false,
  verify: { command: null, error: null },
  warnedRoots: new Set(),
  hadBlockingFailure: false,
  fingerprintFailureLogged: false,
});
const hashContent = (content: string): string =>
  createHash("sha256").update(content).digest("hex").slice(0, 16);
const isRiskRule = (rule: Finding["rule"]): rule is RiskRule => rule.startsWith("risk.");
const failureRows = (findings: readonly Finding[]) =>
  findings.map(({ rule, detail }) => ({ rule, detail }));

/** the work tree holding cwd; null outside one, or when cwd or git is missing. other failures throw. */
function repoRootOf(cwd: string): string | null {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]).trim() || null;
  } catch (error) {
    const failure = error instanceof Error ? error : {};
    const stderr = "stderr" in failure ? textOf(failure.stderr) : "";
    const code = "code" in failure ? textOf(failure.code) : "";
    // LC_ALL=C in git() keeps these messages untranslated; a missing directory or git is ENOENT.
    const outside =
      /^fatal: (?:not a git repository|this operation must be run in a work tree)/m.test(stderr);
    if (outside || code.toLowerCase() === "enoent") return null;
    throw error;
  }
}
function formatFailures(failures: readonly Finding[], policy: Policy): string {
  const name = (rule: Finding["rule"]) =>
    isRiskRule(rule) ? rule : `${policy.familyOf(rule)}/${rule}`;
  return `[GATE CHECKER — deterministic post-turn gate]\n\nthe following machine-checked gates failed:\n\n${failures.map((failure, index) => `${index + 1}. ${name(failure.rule)}\n   ${failure.detail}`).join("\n\n")}\n\nthese are deterministic checks, not model judgment. fix each failure before yielding. do not repeat the same response.`;
}

/** the gate's per-load state: the level, the session and the open request with its continuation chain. */
class GateRoot implements GateHost {
  readonly mutationLease: MutationLease;
  readonly commitRoutingEnabled: boolean;
  config: GateConfig;
  // an unreadable config file keeps the gate armed on the environment or default level, flagged in the status.
  configUnreadable = false;
  standing: ReplayStanding = { current: new Set() };
  policy: Policy;
  sessionId: string | null = null;
  // a failed journal write or an unreadable journal; it fails the next stop until a request closes cleanly.
  journalRecovery: string | null = null;
  request = freshRequest();

  constructor(
    readonly pi: ExtensionAPI,
    readonly modules: GateModules,
  ) {
    const store = modules.config;
    try {
      this.config = store.read();
    } catch (error) {
      this.configUnreadable = true;
      const what = `config ${store.path} could not be read; using the environment or default level`;
      this.logFailure(what, error);
      this.config = store.fallback();
    }
    const standing = modules.replay.standing();
    if (isUnknown(standing)) this.pi.logger.warn(`gate-checker: ${standing.reason}`);
    else this.standing = standing;
    this.policy = modules.createPolicy(this.config.level, this.standing);
    this.mutationLease = modules.createMutationLease({
      enabled: () => this.policy.enabled,
      requestId: () => this.request.id,
      repoRoot: () => this.request.repoRoot,
      record: (event, fields) => this.record(event, fields),
    });
    const agentDir = modules.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
    this.commitRoutingEnabled = existsSync(resolve(agentDir, "skills/git-commit/SKILL.md"));
  }

  // ui, ledger, config and diagnostic-entry failures go to the omp log; they never interrupt a gate transition.
  logFailure(what: string, error: unknown): void {
    this.pi.logger.warn(`gate-checker: ${what}`, { error: String(error) });
  }
  rememberSessionId(context: ExtensionContext): string | null {
    try {
      const current = context.sessionManager.getSessionId();
      this.sessionId = current.trim() ? current : null;
    } catch (error) {
      this.sessionId = null;
      this.logFailure("session id could not be read", error);
    }
    return this.sessionId;
  }
  /**
   * @cc [label:product] gate.ledger-envelope
   * Attribute every extension row to the observing session and its open request; payload identities are retained
   * as holder_request_id and holder_session_id. "unknown" means there was no host session id to join.
   */
  record(event: string, fields: Record<string, unknown>): void {
    try {
      const row: Record<string, unknown> & LedgerEnvelope = {
        ...fields,
        ...(Object.hasOwn(fields, "request_id") ? { holder_request_id: fields.request_id } : {}),
        ...(Object.hasOwn(fields, "session_id") ? { holder_session_id: fields.session_id } : {}),
        request_id: this.request.id,
        session_id: this.sessionId ?? "unknown",
      };
      this.modules.ledger.append(event, row);
    } catch (error) {
      this.logFailure(`ledger append failed for ${event}`, error);
    }
  }
  setStatus(context: ExtensionContext, text: string): void {
    try {
      context.ui.setStatus("gate", text);
    } catch (error) {
      this.logFailure("status update failed", error);
    }
  }
  notify(context: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
    try {
      context.ui.notify(message, level);
    } catch (error) {
      this.logFailure("notification failed", error);
    }
  }
  verifyForRoot(root: string | null): Verify {
    const verify = this.modules.config.verifyFor(this.config, root);
    if (verify.error !== null)
      this.logFailure(`verify command could not be resolved for ${root}`, verify.error);
    return verify;
  }
  policyFingerprint({ command, error }: Verify): string {
    const verify = error === null ? (command ?? "") : "\0unresolved";
    return hashContent(`${this.config.level}\n${verify}\n${this.config.complexityCmd ?? ""}`);
  }
  appendJournal(kind: JournalKind, fields: JournalFields = {}): void {
    const { id } = this.request;
    if (!id) return;
    try {
      const { journal } = this.modules;
      this.pi.appendEntry(journal.entryType, journal.record(kind, id, fields));
    } catch (error) {
      this.journalRecovery = `gate journal could not record ${kind}: ${String(error)}`;
    }
  }
  /** the tree key verify caches on; a failure is logged once per request, and its key matches none. */
  fingerprint(cwd: string): string {
    const { key, error } = this.modules.scope.fingerprint(cwd);
    if (error !== null && !this.request.fingerprintFailureLogged) {
      this.request.fingerprintFailureLogged = true;
      this.logFailure(`git tree could not be fingerprinted in ${cwd}`, error);
    }
    return key;
  }
  /** the verify command the status shows: the open request's, else the one given. */
  shownVerify(fallback: string | null): string | null {
    return this.request.id ? this.request.verify.command : fallback;
  }
  armingStatus(verifyCommand = this.shownVerify(null)): string {
    const { policy, config } = this;
    const bits = [policy.enabled ? `gate: ${config.level}` : "gate: off"];
    if (this.configUnreadable) bits.push("⚠ config unreadable");
    if (!policy.enabled) return bits.join(" · ");
    if (policy.mode("verify") !== "off" && verifyCommand) bits.push(`verify: ${verifyCommand}`);
    if (policy.mode("complexity") !== "off" && config.complexityCmd)
      bits.push(`complexity: ${config.complexityCmd}`);
    if (policy.mode("commit") === "block" && !policy.unproven.has("commit"))
      bits.push("commit required");
    return bits.join(" · ");
  }
  sessionVerify(cwd: string): string | null {
    if (!this.policy.enabled) return null;
    try {
      return this.verifyForRoot(repoRootOf(cwd)).command;
    } catch (error) {
      this.logFailure("the session repository could not be resolved", error);
      return null;
    }
  }
  levelDescription(verifyCommand: string | null): string {
    const { unproven } = this.policy;
    const families = [...unproven].join(", ");
    const pending = unproven.size ? `\n  blocks only after replay: ${families}` : "";
    const level = this.policy.describe(verifyCommand, this.config.complexityCmd);
    return `${level}${pending}\nsource: ${this.modules.config.path}`;
  }
  verifyDescription(command: string | null): string {
    return `verify: ${command ?? "no command set for this repository"}\nsource: ${this.modules.config.path}`;
  }

  gatesStatus(context: ExtensionContext): void {
    this.notify(context, this.levelDescription(this.sessionVerify(context.cwd)), "info");
  }
  applyLevel(level: Level, context: ExtensionContext): void {
    const store = this.modules.config;
    try {
      this.config = { ...store.read(), level };
      this.configUnreadable = false;
    } catch (error) {
      this.configUnreadable = true;
      this.logFailure(`config ${store.path} could not be read`, error);
      this.notify(context, `could not change gate level: ${String(error)}`, "error");
      this.setStatus(context, this.armingStatus());
      return;
    }
    this.policy = this.modules.createPolicy(level, this.standing);
    this.request.verifyCache = null;
    this.request.lastBlockingKey = null;
    try {
      const saved = store.save(this.config);
      if (saved.ok) this.config.source = "config";
      else this.notify(context, `could not save gate config: ${saved.error}`, "error");
    } catch (error) {
      this.notify(context, `could not save gate config: ${String(error)}`, "error");
    }
    const verifyCommand = this.sessionVerify(context.cwd);
    this.notify(context, this.levelDescription(verifyCommand), "info");
    this.setStatus(context, this.armingStatus(this.shownVerify(verifyCommand)));
  }
  applyVerify(command: string, context: ExtensionContext): void {
    const store = this.modules.config;
    const fail = (error: unknown): void => {
      const what = "/gates verify could not read or update the repository's verify command";
      this.logFailure(what, error);
      this.notify(context, `${what}: ${String(error)}`, "error");
    };
    try {
      const root = repoRootOf(context.cwd);
      if (root === null) {
        this.notify(context, "/gates verify requires a Git work tree", "error");
        return;
      }
      if (!command) {
        const current = store.verifyFor(store.read(), root);
        if (current.error !== null) fail(current.error);
        else this.notify(context, this.verifyDescription(current.command), "info");
        return;
      }
      const parsed = command === "off" ? null : this.modules.commands.parse(command);
      if (parsed && "refusal" in parsed) {
        this.notify(context, parsed.refusal, "error");
        return;
      }
      const selected = command === "off" ? null : command;
      const saved = store.setVerify(root, selected);
      if (!saved.ok) {
        this.notify(context, `could not save gate config: ${saved.error}`, "error");
        return;
      }
      this.config = { ...this.config, verify: saved.config.verify };
      this.configUnreadable = false;
      this.notify(context, this.verifyDescription(selected), "info");
      this.setStatus(context, this.armingStatus(this.shownVerify(selected)));
    } catch (error) {
      fail(error);
    }
  }
  recordFrustration(params: FrustrationInput, context: ExtensionContext) {
    const result = this.modules.frustrations.record(params, {
      sessionFile: context.sessionManager.getSessionFile() ?? "",
      sessionId: this.rememberSessionId(context) ?? "",
      requestId: this.request.id,
      repoRoot: this.request.repoRoot ?? context.cwd,
      cwd: context.cwd,
    });
    if (!result.ok) return { isError: true, text: `${result.stage} error: ${result.error}` };
    const hadErrors =
      this.modules.evidence.snapshot().hadToolError || this.request.hadBlockingFailure;
    if (params.type === "none" && hadErrors)
      this.record("clean_under_errors", { agent_id: params.agent_id });
    const text = `recorded frustration for ${params.agent_id}: ${params.complaint}`;
    return { isError: false, text };
  }

  /** a request started outside git binds the first candidate repository a tool call reaches. */
  bindRepository(input: ToolInput, context: ExtensionContext): void {
    const { request } = this;
    const { scope } = this.modules;
    if (!request.id || request.hasGit) return;
    for (const candidate of scope.candidates(input, context.cwd)) {
      const bound = scope.bind([candidate], request.id);
      // the reason already names the skipped candidate: "repository binding skipped <candidate>: …".
      if (isUnknown(bound)) this.pi.logger.warn(`gate-checker: ${bound.reason}`);
      if (bound === null || isUnknown(bound)) continue;
      request.hasGit = true;
      request.repoRoot = bound.repo_root;
      request.verify = this.verifyForRoot(bound.repo_root);
      this.appendJournal("repository_bound", {
        repo_root: bound.repo_root,
        baseline_sha: bound.baseline_sha,
        baseline_dirty: [...bound.baseline_dirty].sort(),
        baseline_snapshots_hash: bound.baseline_snapshots_hash,
        policy_fingerprint: this.policyFingerprint(request.verify),
      });
      this.setStatus(context, this.armingStatus());
      return;
    }
  }
  reportRepositoryLimit(input: ToolInput, context: ExtensionContext): void {
    const authoritative = this.request.repoRoot;
    if (!authoritative || (!input.cwd && !input.path && !input.paths)) return;
    for (const candidate of this.modules.scope.candidates(input, context.cwd)) {
      let root: string | null;
      try {
        root = repoRootOf(candidate);
      } catch (error) {
        this.logFailure(`repository limit check failed for ${candidate}`, error);
        continue;
      }
      if (!root || root === authoritative || this.request.warnedRoots.has(root)) continue;
      this.request.warnedRoots.add(root);
      const entry = { authoritative_root: authoritative, ignored_root: root, ts: Date.now() };
      try {
        this.pi.appendEntry("omp.gate-checker.repository-limit", entry);
      } catch (error) {
        this.logFailure("repository limit entry failed", error);
      }
    }
  }
  discardBlobs(root: string | null, id: string | null): void {
    try {
      this.modules.scope.discard(root, id);
    } catch (error) {
      this.logFailure(`baseline blob cleanup failed for request ${id}`, error);
    }
  }
  // the one place request state resets; a closed request leaves no chain count or blocking key behind.
  forgetRequest(recovery: string | null): void {
    this.modules.evidence.reset();
    this.modules.scope.reset();
    this.request = freshRequest();
    this.journalRecovery = recovery;
  }
  terminalJournal(outcome: string, releaseReason?: ReleaseReason): void {
    // only a failed terminal write leaves a recovery behind for the next request.
    this.journalRecovery = null;
    const fields = releaseReason ? { outcome, release_reason: releaseReason } : { outcome };
    this.appendJournal("terminal", fields);
    if (!this.journalRecovery) this.discardBlobs(this.request.repoRoot, this.request.id);
    this.mutationLease.releaseAll("terminal_journal");
    this.forgetRequest(this.journalRecovery);
  }

  subagentEvent(event: unknown): void {
    const { evidence, provenance } = this.modules;
    const report = provenance.fromEvent(event);
    if (report) evidence.setSubagents(provenance.merge(evidence.snapshot().subagents, report));
  }
  childEnded(sessionFile: string): void {
    this.mutationLease.releaseStaleSession(this.request.repoRoot, sessionFile, "child_lifecycle");
  }
  childInstructions(): string | null {
    return this.policy.enabled ? this.modules.provenance.childInstructions : null;
  }
  restoreJournal(context: ExtensionContext): string | null | undefined {
    const { scope, evidence, journal } = this.modules;
    this.mutationLease.releaseAll("journal_restore");
    const priorSessionId = this.sessionId;
    const prior = this.request;
    this.rememberSessionId(context);
    let cwdRoot: string | null | undefined;
    let unrestorable: string | null = null;
    try {
      cwdRoot = repoRootOf(context.cwd);
    } catch (error) {
      unrestorable = `the session repository could not be resolved: ${String(error)}`;
      this.logFailure("the session repository could not be resolved", error);
    }
    const finish = (): string | null | undefined => {
      const sessionFile = context.sessionManager.getSessionFile();
      const root = prior.repoRoot ?? cwdRoot ?? null;
      this.mutationLease.releaseStaleSession(root, sessionFile, "journal_restore_stale");
      return cwdRoot;
    };
    const state = journal.restore(context.sessionManager.getBranch());
    if (state.status !== "active") {
      const recovery = state.status === "recovery_required";
      if (recovery && state.baseline_sha !== null)
        this.discardBlobs(state.repo_root, state.request_id);
      this.forgetRequest(recovery ? (state.reason ?? "gate journal recovery required") : null);
      if (this.journalRecovery) this.setStatus(context, "⚠ gate journal recovery required");
      return finish();
    }
    const sameRequest =
      priorSessionId === this.sessionId &&
      prior.id === state.request_id &&
      prior.repoRoot === state.repo_root;
    // another session, request or root never inherits this one's first-touch snapshots or evidence.
    if (!sameRequest) {
      scope.reset();
      evidence.reset();
    }
    let restored = false;
    if (state.repo_root && state.request_id && state.baseline_sha !== null && !unrestorable) {
      const result = scope.restore(state, state.request_id, state.unreadable_snapshots);
      if (isUnknown(result)) unrestorable = result.reason;
      else restored = true;
    }
    // A resumed request may have bound a repository other than the session cwd.
    const verify = sameRequest ? prior.verify : this.verifyForRoot(state.repo_root);
    if (
      !restored ||
      (cwdRoot && cwdRoot !== state.repo_root) ||
      state.policy_fingerprint !== this.policyFingerprint(verify)
    ) {
      if (state.baseline_sha !== null) this.discardBlobs(state.repo_root, state.request_id);
      this.forgetRequest(
        unrestorable ??
          "the restored request lacks complete adjudication evidence; start a fresh request",
      );
      this.setStatus(context, "⚠ stale gate journal closed");
      return finish();
    }
    if (!sameRequest) this.request = freshRequest(state.request_id);
    if (state.unreadable_snapshots.length) evidence.markWrote();
    const request = this.request;
    request.continuationCount = state.continuation;
    request.lastBlockingKey = state.failure_hash;
    request.hasGit = true;
    request.repoRoot = state.repo_root;
    request.verify = verify;
    return finish();
  }
  sessionSwitch(context: ExtensionContext): void {
    try {
      this.restoreJournal(context);
    } catch (error) {
      this.forgetRequest("gate journal could not be restored after a session switch");
      this.rememberSessionId(context);
      this.logFailure("session switch journal restore failed", error);
    }
  }
  sessionStart(context: ExtensionContext): void {
    const cwdRoot = this.restoreJournal(context);
    const { enabled } = this.policy;
    const verify = this.request.id || !enabled ? null : this.verifyForRoot(cwdRoot ?? null);
    let status = this.armingStatus(this.shownVerify(verify?.command ?? null));
    if (this.request.id) status = `${status} · resumed`;
    else if (enabled && cwdRoot === null) status = `${status} · low: no git`;
    this.setStatus(context, status);
  }
  /**
   * @cc [label:ceiling] gate.continuation-abandon-inference
   * omp drops a forced-continuation chain without saying so, so a new non-slash prompt typed while idle closes the
   * open chain as superseded; steering messages during a run and slash commands leave the active request alone.
   * until: omp emits an event when a continuation is abandoned.
   */
  userInput(text: string, context: ExtensionContext): void {
    if (!this.request.id || this.request.continuationCount === 0 || !context.isIdle()) return;
    if (!text.trimStart().startsWith("/")) this.terminalJournal("superseded");
  }
  startRequest(context: ExtensionContext): void {
    const { scope, evidence } = this.modules;
    this.rememberSessionId(context);
    if (this.request.continuationCount > 0) return;
    // a request still open here never reached a terminal decision; it ends as superseded first.
    if (this.request.id) this.terminalJournal("superseded");
    else this.mutationLease.releaseAll("agent_start");
    evidence.reset();
    scope.reset();
    const id = randomUUID();
    const request = freshRequest(id);
    this.request = request;
    const bound = scope.bind([context.cwd], id);
    const saved = scope.saved();
    request.hasGit = bound !== null;
    request.repoRoot = saved?.repo_root ?? null;
    request.verify = this.verifyForRoot(request.repoRoot);
    this.appendJournal("request_start", {
      repo_root: saved?.repo_root ?? context.cwd,
      baseline_sha: saved?.baseline_sha ?? null,
      baseline_dirty: [...(saved?.baseline_dirty ?? [])].sort(),
      baseline_snapshots_hash: saved?.baseline_snapshots_hash ?? null,
      policy_fingerprint: this.policyFingerprint(request.verify),
    });
    if (bound === null) {
      this.setStatus(context, `${this.armingStatus()} · low: no git`);
      this.record("no_git", { reason: "no-git-repo", cwd: context.cwd });
    } else this.setStatus(context, this.armingStatus());
  }

  async toolCall(call: ToolCall, context: ExtensionContext): Promise<string | null> {
    if (!this.policy.enabled) return null;
    const { scope, evidence, rules } = this.modules;
    if (this.sessionId === null) this.rememberSessionId(context);
    this.bindRepository(call.input, context);
    this.reportRepositoryLimit(call.input, context);
    const { writes } = evidence.observeCall(call, context.cwd);
    const touched = writes === null ? undefined : scope.touch(writes, context.cwd);
    if (touched) {
      this.logFailure(`first-touch snapshot could not be read for ${writes}`, touched.reason);
      this.appendJournal("snapshot_unreadable", { path: touched.key, error: touched.reason });
    }
    // block rather than rewrite: rewriting a shell command changes its meaning (`||`, `-a`, `-F`).
    const routed = call.toolName === "bash" && this.commitRoutingEnabled;
    if (routed && rules.rawCommit(call.input.command)) return rawCommitReason;
    return this.mutationLease.onToolCall(call, context);
  }
  toolResult(result: ToolResult, context: ExtensionContext): string | null {
    const { evidence, rules } = this.modules;
    const { added } = evidence.observeResult(result);
    if (!this.policy.inline || !added || result.isError) return null;
    if (this.sessionId === null) this.rememberSessionId(context);
    let findings: Finding[];
    try {
      findings = rules.inline(added, this.request.repoRoot ?? context.cwd);
    } catch (error) {
      this.logFailure("inline forbidden markers could not be loaded", error);
      return null;
    }
    const fresh = evidence.unflagged(findings);
    if (!fresh.length) return null;
    const path = result.input.path ?? "";
    const tool = result.toolName;
    for (const { rule, detail } of fresh) this.record("inline_flag", { rule, path, detail, tool });
    return `\n[GATE CHECKER — inline]\n${fresh.map((hit) => `  • ${hit.detail}`).join("\n")}\nFix this now, while you are in the file. The completion gate checks it again at session stop.`;
  }

  /** what the request changed, with its risk advisories; null when the scope cannot be judged. */
  requestChanges(cwd: string, failures: Finding[]): ChangeSet | null {
    try {
      const changes = this.modules.scope.changes(cwd);
      if (isUnknown(changes)) {
        const detail = `repository scope could not be resolved: ${changes.reason}`;
        failures.push({ rule: "repo_state_unreadable", detail });
        return null;
      }
      const digest = changes.scope?.digest.slice(0, 12);
      for (const risk of changes.scope ? this.modules.auditRisks(changes.scope) : []) {
        const { path, line, detail } = risk.evidence;
        const note = `${path}${line ? `:${line}` : ""}: ${detail} (scope ${digest})`;
        failures.push({ rule: risk.id, severity: "warn", detail: note });
      }
      return changes;
    } catch (error) {
      const detail = `repository scope could not be resolved: ${String(error)}`;
      failures.push({ rule: "repo_state_unreadable", detail });
      return null;
    }
  }
  /** run verify unless the tree matches the last passed run; a superseded request records nothing. */
  async runVerify(context: ExtensionContext, cwd: string, command: string) {
    const { evidence, commands } = this.modules;
    const request = this.request;
    const key = this.fingerprint(cwd);
    if (request.verifyCache?.key === key) {
      evidence.setVerified(true);
      return null;
    }
    this.setStatus(context, `running verify: ${command}`);
    const run = await commands.verify(cwd, command);
    if (this.request !== request) return null;
    let failure = run.failure;
    let ended: "exit" | "timeout" | "tree" | null = run.kind;
    if (!failure && this.fingerprint(cwd) !== key) {
      ended = "tree";
      const shown = run.tail
        ? `last output:\n   ${run.tail.replace(/\n/g, "\n   ")}`
        : "it printed no output.";
      failure = {
        rule: "verify_command_failed",
        detail: `\`${command}\` did not verify an unchanged tree. make sure the verify command leaves files unchanged and the tree can be fingerprinted.\n   ${shown}`,
      };
    }
    // output can vary between runs (a pid, a timing), so the stalemate check compares the command, the tree it
    // ran on and how it failed; an unchanged retry then releases, while a changed tree earns another attempt.
    if (failure && ended)
      failure = { ...failure, identity: `${failure.rule}::${command}::${key}::${ended}` };
    const passed = failure === null;
    const receipt = { verify_id: randomUUID(), root: cwd, tree_key: key, command, passed };
    request.verifyCache = passed ? { key } : null;
    evidence.setVerified(passed);
    const outcome = passed ? "passed" : "failed";
    this.appendJournal("verify", { ...receipt, outcome });
    const rules = [passed ? "verify_command_passed" : "verify_command_failed"];
    this.record("gate_eval", { ...receipt, outcome, rules });
    return failure;
  }
  async collectDeliveryFailures(
    context: ExtensionContext,
    assistantText: string,
    changes: ChangeSet,
    failures: Finding[],
  ): Promise<void> {
    const { evidence, rules, commands } = this.modules;
    const request = this.request;
    const gitCwd = request.repoRoot ?? context.cwd;
    const changedCount = changes.files.size;
    const verifyMode = this.policy.mode("verify");
    const { command, error } = request.verify;
    evidence.setVerified(false);
    const verifyDue =
      changedCount > 0 || rules.claimsTestSuccess(assistantText, evidence.snapshot().subagents);
    // an unresolvable or missing command is the user's to configure (`gate.verify-grade`), so it only warns.
    if (request.id && verifyMode !== "off" && verifyDue && error !== null) {
      const detail = `verify command could not be resolved: ${error}`;
      failures.push({ rule: "verify_command_failed", severity: "warn", detail });
    } else if (request.id && verifyMode !== "off" && command && verifyDue) {
      const failure = await this.runVerify(context, gitCwd, command);
      if (this.request !== request) return;
      if (failure) failures.push(failure);
    } else if (changedCount > 0 && verifyMode === "auto" && !command) {
      const detail = `changed ${changedCount} files, but no verify command is configured for this repository. set one with /gates verify.`;
      failures.push({ rule: "no_verify_command", severity: "warn", detail });
    }
    const { complexityCmd } = this.config;
    if (changedCount > 0 && this.policy.mode("complexity") !== "off" && complexityCmd) {
      this.setStatus(context, `running complexity: ${complexityCmd}`);
      const failure = await commands.complexity(gitCwd, complexityCmd, changes.files);
      if (this.request !== request) return;
      if (evidence.snapshot().verifyPassed)
        evidence.setVerified(request.verifyCache?.key === this.fingerprint(gitCwd));
      if (failure) failures.push(failure);
    }
    if (changedCount > 0 && this.policy.mode("commit") !== "off" && request.hasGit) {
      const failure = commands.commitState(gitCwd);
      if (failure) failures.push(failure);
    }
    const input = { assistantText, evidence: evidence.snapshot(), changes, cwd: context.cwd };
    const delivery = rules.delivery(input);
    evidence.markJudged(delivery.judged);
    failures.push(...delivery.findings);
  }
  releaseChain(context: ExtensionContext, settlement: Settlement, releaseReason: ReleaseReason) {
    const { hasGit, continuationCount } = this.request;
    const options = { hasGit, continuationCount, maxContinuations };
    const released = this.policy.release(settlement);
    this.setStatus(context, this.policy.statusText(released, { ...options, releaseReason }));
    this.record("chain_end", {
      outcome: "released_with_failures",
      release_reason: releaseReason,
      continuations: continuationCount,
      rules: settlement.blocking.map((failure) => failure.rule),
      failures: failureRows(settlement.blocking),
      hasGit,
      cwd: context.cwd,
    });
    this.terminalJournal("released_with_failures", releaseReason);
  }
  settleRequest(context: ExtensionContext, failures: Finding[]): Continuation | undefined {
    const settlement = this.policy.settle(failures);
    const { blocking, unsettled: warnings } = settlement;
    const request = this.request;
    const { hasGit, continuationCount } = request;
    const cwd = context.cwd;
    const options = { hasGit, continuationCount, maxContinuations };
    if (warnings.length) {
      const rules = warnings.map((failure) => failure.rule);
      const fields = { rules, failures: failureRows(warnings), severity: "warn", forced: false };
      this.record("gate_eval", { ...fields, hasGit, cwd });
      const notice = `gate checker: ${warnings.length} warning(s) — ${rules.join(", ")}`;
      this.notify(context, notice, "info");
    }
    const rules = blocking.map((failure) => failure.rule);
    const keys = blocking.map(
      (failure) => failure.identity ?? `${failure.rule}::${failure.detail}`,
    );
    const blockingKey = blocking.length ? hashContent(keys.sort().join("\n")) : null;
    if (blockingKey && continuationCount > 0 && blockingKey === request.lastBlockingKey) {
      const unique = [...new Set(rules)].join(", ");
      const notice = `gate checker: ${blocking.length} failure(s) unchanged after a retry — releasing. rules: ${unique}`;
      this.notify(context, notice, "warning");
      this.releaseChain(context, settlement, "stalemate");
      return;
    }
    request.lastBlockingKey = blockingKey;
    if (settlement.state !== "contradicted") {
      this.setStatus(context, this.policy.statusText(settlement, options));
      const resolved = { outcome: "resolved", continuations: continuationCount, hasGit, cwd };
      if (continuationCount > 0) this.record("chain_end", resolved);
      this.terminalJournal(settlement.state === "unknown" ? "passed_with_warnings" : "passed");
      return;
    }
    request.hadBlockingFailure = true;
    const continuation = ++request.continuationCount;
    this.record("gate_eval", {
      rules,
      failures: failureRows(blocking),
      continuationCount: continuation,
      forced: continuation <= maxContinuations,
      hasGit,
      cwd,
      subagents: this.modules.evidence.snapshot().subagents.length,
    });
    this.appendJournal("continuation", { continuation, failure_hash: blockingKey });
    if (continuation > maxContinuations) {
      const notice = `gate checker: ${blocking.length} unresolved failure(s) after ${continuation} continuations — review manually`;
      this.notify(context, notice, "warning");
      this.releaseChain(context, settlement, "continuation_cap");
      return;
    }
    const chained = { ...options, continuationCount: continuation };
    this.setStatus(context, this.policy.statusText(settlement, chained));
    return { continue: true, additionalContext: formatFailures(blocking, this.policy) };
  }
  async completionDecision(context: ExtensionContext): Promise<Continuation | undefined> {
    const request = this.request;
    if (!this.policy.enabled) {
      this.terminalJournal("skipped_disabled");
      return;
    }
    const assistantText = lastAssistantText(context) ?? "";
    const { askedUser, wroteFiles, hadToolError } = this.modules.evidence.snapshot();
    if (!assistantText && !askedUser && !this.journalRecovery && !wroteFiles && !hadToolError) {
      this.terminalJournal("skipped_no_assistant_text");
      return;
    }
    const failures: Finding[] = [];
    if (this.journalRecovery)
      failures.push({ rule: "gate_state_unrecoverable", detail: this.journalRecovery });
    const changes = this.requestChanges(context.cwd, failures);
    let canAdjudicate = changes !== null;
    try {
      // a scope that cannot be read still reports a forbidden-marker file that cannot be loaded.
      const root = request.repoRoot ?? context.cwd;
      failures.push(...this.modules.rules.preflight(changes?.added ?? new Map(), root));
      if (changes) await this.collectDeliveryFailures(context, assistantText, changes, failures);
    } catch (error) {
      canAdjudicate = false;
      const detail = `delivery evidence could not be read: ${String(error)}`;
      failures.push({ rule: "repo_state_unreadable", detail });
    }
    if (this.request !== request) return;
    // a question-only turn skips adjudication, but a verify failure from its test-success claim that grades to
    // blocking still settles, so the agent gets it back.
    const verifyBlocks =
      this.policy.settle(failures.filter(({ rule }) => rule === "verify_command_failed")).blocking
        .length > 0;
    if (
      canAdjudicate &&
      askedUser &&
      changes?.files.size === 0 &&
      !verifyBlocks &&
      !this.journalRecovery &&
      !failures.some(({ rule }) => rule === "hardcoded_home_path")
    ) {
      this.setStatus(context, this.armingStatus());
      this.terminalJournal("skipped_user_question");
      return;
    }
    return this.settleRequest(context, failures);
  }
  async sessionStop(event: StopEvent, context: ExtensionContext): Promise<StopDecision> {
    const id = this.rememberSessionId(context);
    const completion = await this.completionDecision(context).catch((error: unknown) => {
      this.logFailure("completion decision failed", error);
      return undefined;
    });
    if (completion || id === null) return completion;
    return decideStop(event, { cwd: context.cwd, sessionId: id }, (owner, error) =>
      this.logFailure(`${owner} stop decision failed`, error),
    );
  }
}

/**
 * @cc [label:product] gate.user-prompt-boundary
 * Only forced continuations share request evidence. A non-slash interactive/RPC prompt submitted while idle supersedes
 * an open continuation chain before the next agent_start; steering input during a run does not.
 * Gate subprocess results from superseded requests cannot settle or journal a later request.
 */
export const registerGates: RegisterGates = (pi, modules) => {
  registerHost(pi, new GateRoot(pi, modules), modules.frustrations.taxonomy(null));
};

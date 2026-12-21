/**
 * @cc [label:architecture] gate.contract
 * Types, host shapes and module interfaces of the gate checker. A module imports this file, `git.ts`, node
 * and the omp host; it never imports another module, except a lower module built by the same item.
 * `index.ts` and `bin.ts` build `GateModules` and `GateCliModules` from the real factories; `extension.ts` and `cli.ts` take
 * them. Identifiers are camelCase; object keys that are persisted, printed as JSON or sent to the host keep
 * their snake_case names, because stored state and clients read them.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** one way to say "not known". never rendered as pass. */
export type Unknown = { state: "unknown"; reason: string };
export const isUnknown = (value: unknown): value is Unknown =>
  typeof value === "object" && value !== null && (value as Unknown).state === "unknown";

/**
 * Exactly legacy `String(value)` for a value read from disk, the host or a catch clause: an Error reads
 * `Error: message`, a plain object `[object Object]`, an array its comma-joined items. The cast only tells
 * the no-base-to-string lint rule that the default object text is intended here.
 */
export function textOf(value: unknown): string {
  return String(value as string);
}

export type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------- policy

export type Level = "off" | "lo" | "med" | "hi";
export type Family =
  | "completion"
  | "citation"
  | "snapshot"
  | "manifest"
  | "subagentClaim"
  | "verify"
  | "complexity"
  | "commit"
  | "runtime";
/** how a family's findings act at a level: dropped, warned, blocked, or kept at their own severity (`auto`). */
export type Mode = "off" | "warn" | "block" | "auto";

/** every rule a stop can report. persisted in ledger rows and shown to the model. */
export type GateRule =
  | "unfinished_code_marker"
  | "hardcoded_home_path"
  | "claimed_edit_not_in_diff"
  | "test_claim_unverified"
  | "unknown_snapshot_tag"
  | "subagent_no_changed_files_list"
  | "subagent_listed_file_not_in_diff"
  | "subagent_claimed_edit_not_in_diff"
  | "subagent_test_claim_unverified"
  | "verify_command_failed"
  | "no_verify_command"
  | "complexity_check_failed"
  | "uncommitted_changes"
  | "gate_state_unrecoverable"
  | "repo_state_unreadable";
/** rules replay can judge: the stop rules plus the tool-call admissions. */
export type ReplayRule = GateRule | "raw_commit" | "ncm_admit";

/** the gate config file. `verify` maps a repository's git common dir to its verify command. */
export type GateConfig = {
  level: Level;
  verify: Record<string, string>;
  complexityCmd: string | null;
  source: string;
};

/** a risk advisory's id, such as `risk.dependencies`; it has no family and keeps its own severity. */
export type RiskRule = `risk.${string}`;
/** a gate finding before grading. */
export type Finding = {
  rule: GateRule | RiskRule;
  detail: string;
  severity?: "block" | "warn";
  /** what makes two findings the same failure for the stalemate check; when absent, rule and detail do. */
  identity?: string;
};

/**
 * satisfied: no finding. contradicted: at least one finding grades to block.
 * unknown: findings exist and none blocks. released: the stop was let go with blocking findings unresolved.
 */
export type SettlementState = "satisfied" | "contradicted" | "unknown" | "released";
export type Settlement = { state: SettlementState; blocking: Finding[]; unsettled: Finding[] };

// ---------------------------------------------------------------------------------------------- replay

export type ReplayExpect = "catch" | "allow";
/** one historical decision: a transcript file, the 1-based line of the event, and what the rule should do there. */
export type ReplayCase = {
  rule: ReplayRule;
  transcript: string;
  line: number;
  expect: ReplayExpect;
};
/** one tool call as the transcript recorded it. */
export type ReplayEvent = {
  line: number;
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
};
/** the request up to and including the case line, in order. finalText is the assistant text at that line, "" for a tool call. */
export type ReplayTrace = { prompt: string; events: ReplayEvent[]; finalText: string };
/** Unknown when the trace lacks an observation the rule needs. */
export type ReplayPredicate = (
  trace: ReplayTrace,
  c: ReplayCase,
) => ReplayExpect | Unknown | Promise<ReplayExpect | Unknown>;
export type ReplayReport = {
  rule: ReplayRule;
  caught: number;
  allowed: number;
  missed: ReplayCase[];
  wronglyBlocked: ReplayCase[];
  unevaluable: ReplayCase[];
};
/** persisted in records.json. current only while ruleHash equals the hash of the rule's source file. */
export type ReplayRecord = { rule: ReplayRule; ruleHash: string; at: string; caught: number };
/**
 * @cc [label:product] gate.replay-catalog
 * Each replayable rule names the one file whose bytes identify its implementation, so editing another
 * rule's file never makes this rule's record stale. Replay hashes `source`, then judges with
 * `load(hash)`, which imports that file tagged with the hash, so a record binds to the bytes that judged.
 * A rule outside the catalog has no predicate, so it is never current.
 */
export type ReplayCatalog = ReadonlyMap<
  ReplayRule,
  { source: URL; load(hash: string): Promise<ReplayPredicate> }
>;
/** the rules whose replay record matches their current source hash. */
export type ReplayStanding = { current: ReadonlySet<ReplayRule> };

// ---------------------------------------------------------------------------------------------- host shapes

/** shapes the root validates from untrusted host events before any module sees them. */
export type TaskInput = { task?: string; context?: string; tasks?: TaskInput[] };
/** `paths` holds every file an `edit` names: omp sends them only as patch headers, which the host layer reads. */
export type ToolInput = {
  cwd?: string;
  path?: string;
  paths?: string[];
  content?: string;
  command?: string;
  task?: string;
  context?: string;
  tasks?: TaskInput[];
};
export type StructuredManifest = {
  changed?: string[];
  changedFiles?: string[];
  changed_files?: string[];
  manifest?: string[];
};
export type AgentResult = {
  id: string;
  output?: string;
  structuredOutput?: { data?: StructuredManifest };
};
/** omp prints each line an edit added as `+<line in the new file>|<text>`. */
export type EditedFile = { path?: string; diff?: string };
/** an edit of one file carries that file's `path` and `diff` itself; `perFileResults` lists several. */
export type ToolDetails = EditedFile & { perFileResults?: EditedFile[]; results?: AgentResult[] };
/** `sessionId` when the event names one; otherwise the session comes from the host context. */
export type ToolCall = {
  toolName: string;
  toolCallId: string;
  input: ToolInput;
  sessionId?: string;
};
/** `text` joins the result's text blocks; other blocks are not evidence. */
export type ToolResult = {
  toolName: string;
  toolCallId: string;
  input: ToolInput;
  text: string;
  details?: ToolDetails;
  isError: boolean;
};
/** omp emits it for every prepared call, including denied, blocked and skipped ones. */
export type ToolEnd = { toolCallId: string; isError: boolean };
/** one session branch entry, as `sessionManager.getBranch()` returns it. */
export type BranchEntry = {
  type: string;
  customType?: string;
  data?: unknown;
  /** some host messages (bash executions) carry no `content`. */
  message?: { role: string; content?: unknown };
};
/** omp's hashline snapshot tag, `[path#1A2B]`: a host format the evidence and citation rules both read. */
export const SNAPSHOT_TAG = /\[([^\]]+?)#([0-9A-Fa-f]{4})\]/g;

// ---------------------------------------------------------------------------------------------- scope

export type AddedLine = { line: number; text: string };
export type AddedMap = Map<string, AddedLine[]>;
export type RepoIdentity = { repo_root: string; common_dir: string; key: string };
export type AuditKind = "uncommitted" | "request" | "base" | "commit";
export type AuditOptions = {
  kind: AuditKind;
  cwd: string;
  base?: string;
  commit?: string;
  folder?: string;
  requestId?: string;
};
export type ScopeFile = {
  path: string;
  type: string;
  staged: boolean;
  unstaged: boolean;
  old_path: string | null;
  old_mode: string | null;
  new_mode: string | null;
  binary: boolean;
  submodule: boolean;
};
/** `gate-checker audit --json` prints this shape; clients parse it. */
export type AuditScope = {
  version: number;
  kind: AuditKind;
  repo_root: string;
  resolved: Record<string, unknown>;
  folder: string | null;
  files: ScopeFile[];
  added: Record<string, AddedLine[]>;
  digest: string;
};
/** the persisted half of a request's repository binding; the journal stores these keys. */
export type ScopeSave = {
  repo_root: string | null;
  baseline_sha: string | null;
  baseline_dirty: string[];
  baseline_snapshots_hash: string | null;
};
/** what a request changed. `git` is false in first-touch mode, where `scope` is null. */
export type ChangeSet = {
  git: boolean;
  root: string;
  files: ReadonlySet<string>;
  added: ReadonlyMap<string, readonly AddedLine[]>;
  scope: AuditScope | null;
  /** whether a path the model claims, relative to the session cwd or absolute, is among the changed files. */
  has(claimed: string): boolean;
  /** whether this change set can say if that path changed: always with git; first-touched paths only without. */
  judges(claimed: string): boolean;
};
export type RiskFinding = {
  id: RiskRule;
  category: string;
  severity: "advisory";
  evidence: { path: string; line: number | null; change_type: string; detail: string };
};

/**
 * @cc [label:product] gate.scope-request
 * One scope per session holds the active request's binding: the baseline commit, the dirty files at
 * baseline, the baseline blobs and the first-touch snapshots. `reset` forgets them; `discard` deletes a
 * request's blobs from disk. Changes are judged against that binding only: a file dirty at baseline is
 * left out until it changes again, and then only the lines added after the baseline count.
 */
export interface Scope {
  reset(): void;
  /** the repositories a tool call points at, nearest existing directory first. */
  candidates(input: ToolInput, cwd: string): string[];
  /** bind the request to the first candidate inside a git work tree; null when already bound or none is one. */
  bind(candidates: readonly string[], requestId: string): ScopeSave | Unknown | null;
  /**
   * remember a file's bytes before the request first writes it, when no baseline covers that path. An
   * unreadable file yields its snapshot key (cwd-relative when inside cwd), which the journal records.
   */
  touch(path: string, cwd: string): void | (Unknown & { key: string });
  changes(cwd: string): ChangeSet | Unknown;
  /**
   * equal while the bound tree and the first-touched files are unchanged; `error` when they could not be read,
   * with a one-off key.
   */
  fingerprint(cwd: string): { key: string; error: string | null };
  saved(): ScopeSave | null;
  /** rebuild a binding from the journal, including first-touch snapshots that were unreadable, which stay failed. */
  restore(
    saved: ScopeSave,
    requestId: string,
    unreadable: ReadonlyArray<{ path: string; error: string }>,
  ): void | Unknown;
  discard(repoRoot: string | null, requestId: string | null): void;
  audit(options: AuditOptions): AuditScope;
}

// ---------------------------------------------------------------------------------------------- evidence

export type SubagentReport = { id: string; report: string; manifest: string[] | null };
export type EvidenceSnapshot = {
  askedUser: boolean;
  wroteFiles: boolean;
  hadToolError: boolean;
  verifyPassed: boolean;
  snapshotTags: ReadonlySet<string>;
  subagents: readonly SubagentReport[];
  /** keys of child reports the rules already judged in this request; see `Rules.delivery`. */
  judgedChildren: ReadonlySet<string>;
};
/**
 * @cc [label:product] gate.evidence-tools
 * Evidence knows which tool names count as asking the user, writing files, reading snapshots and running
 * sub agents. The host layer names `write` and `edit` only to read their target files from omp's arguments, and
 * the mutation lease only to pick the calls it covers. A write or edit result returns the lines it added, so the
 * root can check them inline; a finding already flagged in this request is not flagged again.
 */
export interface Evidence {
  reset(): void;
  /** the files a call is about to write, resolved against cwd; empty for calls that write nothing. */
  observeCall(call: ToolCall, cwd: string): { writes: string[] };
  observeResult(result: ToolResult): { added: AddedMap | null };
  /** replace the request's child reports with this list, already merged by `Provenance.merge`. */
  setSubagents(reports: readonly SubagentReport[]): void;
  /** a restored request that held first-touch snapshots counts as having written files. */
  markWrote(): void;
  /** the outcome of the gate's own verify run in this delivery pass; false clears an earlier pass. */
  setVerified(passed: boolean): void;
  /** remember child reports the rules judged, so later continuations of this request skip them. */
  markJudged(keys: readonly string[]): void;
  /** the findings not yet flagged in this request; marks them flagged. */
  unflagged(findings: readonly Finding[]): Finding[];
  snapshot(): EvidenceSnapshot;
}

/**
 * @cc [label:product] gate.child-manifest
 * Provenance owns the child manifest grammar: the instructions a sub agent receives, the text block and
 * JSON keys it parses, and the merge of reports by child id: a later report's fields replace the earlier
 * ones, except an empty string or null, which keeps the earlier value; an explicit empty list replaces.
 */
export interface Provenance {
  readonly childInstructions: string;
  fromDetails(details: ToolDetails | undefined): SubagentReport[];
  fromEvent(payload: unknown): SubagentReport | null;
  merge(reports: readonly SubagentReport[], incoming: SubagentReport): SubagentReport[];
}

// ---------------------------------------------------------------------------------------------- rules

export type DeliveryInput = {
  assistantText: string;
  evidence: EvidenceSnapshot;
  changes: ChangeSet;
  cwd: string;
};
/**
 * @cc [label:product] gate.rules
 * Rules turn a finished request into completion, citation, snapshot, manifest and subagent-claim findings.
 * They read the repository's marker file and the agent home-path rule themselves and run no command. The
 * stop reports findings in the legacy order: the root's scope findings, then `preflight`, then the gate
 * commands' findings, then `delivery`.
 */
export interface Rules {
  /**
   * before any gate command runs: a forbidden-marker file that cannot be loaded, then home-path findings in
   * the added lines (or the failure to load the home-path rule).
   */
  preflight(added: ReadonlyMap<string, readonly AddedLine[]>, repoRoot: string): Finding[];
  /**
   * after the gate commands: citation, snapshot, manifest and subagent-claim findings, then forbidden markers
   * in the added lines; and the keys of the child reports judged now. A child report whose key is in
   * `evidence.judgedChildren` is not judged again; the root stores the returned keys with `markJudged`.
   */
  delivery(input: DeliveryInput): { findings: Finding[]; judged: string[] };
  /** whether the assistant text or any child report claims tests passed: the verify run is due. */
  claimsTestSuccess(assistantText: string, reports: readonly SubagentReport[]): boolean;
  /**
   * forbidden-marker findings only, in lines a write or edit just added (and for `gate-checker cutover`);
   * `markersPath` names a marker file to use instead of the repository's. Throws when markers cannot be loaded.
   */
  inline(added: AddedMap, repoRoot: string, markersPath?: string | null): Finding[];
  /** whether a bash command makes a raw git commit. */
  rawCommit(command: unknown): boolean;
  readonly catalog: ReplayCatalog;
}

// ---------------------------------------------------------------------------------------------- commands

/**
 * One verify run. `failure` is null when the command exited 0. `kind` says how a run that started failed, a
 * nonzero exit or a timeout, and is null otherwise. `tail` is the last 20 lines the run printed, kept for a
 * passing run too, so a later check of the run can still show its output; it is empty when the run printed nothing.
 */
export type VerifyRun = { failure: Finding | null; kind: "exit" | "timeout" | null; tail: string };

/**
 * @cc [label:security] gate.commands
 * Gate commands run without a shell, as one program with plain arguments, in a detached process group
 * that a timeout kills; output is capped. A command that needs a shell is refused, never wrapped.
 */
export interface Commands {
  parse(command: string): { argv: string[] } | { refusal: string };
  verify(cwd: string, command: string): Promise<VerifyRun>;
  complexity(cwd: string, command: string, changed: ReadonlySet<string>): Promise<Finding | null>;
  /** uncommitted_changes when tracked files differ from HEAD; repo_state_unreadable when git fails. */
  commitState(cwd: string): Finding | null;
}

// ---------------------------------------------------------------------------------------------- config & policy

export interface ConfigStore {
  readonly path: string;
  /** the saved config with unknown levels read as `med`; throws when the file exists but cannot be read or parsed. */
  read(): GateConfig;
  /** the config from the environment and defaults alone, for when the file cannot be read. */
  fallback(): GateConfig;
  save(
    config: Pick<GateConfig, "level" | "verify" | "complexityCmd">,
  ): { ok: true } | { ok: false; error: string };
  /** the verify command `config` holds for a repository's git common dir; `error` when the dir cannot be resolved. */
  verifyFor(
    config: GateConfig,
    repoRoot: string | null,
  ): { command: string | null; error: string | null };
  /** re-reads the file and sets or clears (null) one repository's verify command. */
  setVerify(
    repoRoot: string,
    command: string | null,
  ): { ok: true; config: GateConfig } | { ok: false; error: string };
}

/**
 * @cc [label:product] gate.policy
 * A level sets each family's mode. `off` drops a finding, `warn` warns, `auto` keeps the finding's own
 * severity (block when it has none), as does a risk advisory, which has no family. A `block` family blocks
 * only while every one of its rules has a current replay record; otherwise its findings warn and the family
 * is listed as unproven.
 */
export interface Policy {
  readonly level: Level;
  readonly enabled: boolean;
  readonly inline: boolean;
  mode(family: Family): Mode;
  familyOf(rule: GateRule): Family;
  readonly unproven: ReadonlySet<Family>;
  settle(findings: readonly Finding[]): Settlement;
  release(settlement: Settlement): Settlement;
  statusText(
    settlement: Settlement,
    options: {
      hasGit: boolean;
      continuationCount: number;
      maxContinuations: number;
      releaseReason?: "stalemate" | "continuation_cap";
    },
  ): string;
  describe(verifyCommand: string | null, complexityCmd: string | null): string;
}

// ---------------------------------------------------------------------------------------------- journal

export type JournalKind =
  | "request_start"
  | "repository_bound"
  | "snapshot_unreadable"
  | "verify"
  | "continuation"
  | "terminal";
/** a journal record's payload keys; persisted in the session file. */
export type JournalFields = Partial<VerifyReceipt> &
  Partial<ScopeSave> & {
    outcome?: string;
    release_reason?: string;
    policy_fingerprint?: string;
    tree_fingerprint?: string;
    failure_hash?: string | null;
    continuation?: number;
    path?: string;
    error?: string;
  };
export type JournalState = {
  status: "idle" | "active" | "terminal" | "recovery_required";
  reason: string | null;
  request_id: string | null;
  repo_root: string | null;
  baseline_sha: string | null;
  baseline_dirty: string[];
  baseline_snapshots_hash: string | null;
  policy_fingerprint: string | null;
  continuation: number;
  failure_hash: string | null;
  verify_ids: string[];
  unreadable_snapshots: Array<{ path: string; error: string }>;
  outcome: string | null;
  release_reason: string | null;
};
/**
 * @cc [label:product] gate.journal
 * The journal is the request's durable state inside the session: one custom entry type, versioned
 * records, and a reducer that restores the last request from the branch. A record it cannot read makes
 * the request `recovery_required` until the next `request_start`; it never guesses.
 */
export interface Journal {
  readonly entryType: string;
  record(kind: JournalKind, requestId: string, fields: JournalFields): Record<string, unknown>;
  restore(branch: readonly BranchEntry[]): JournalState;
}

// ---------------------------------------------------------------------------------------------- telemetry

/** fields every ledger row carries so a row can be joined to its request and session transcript. */
export type LedgerEnvelope = { request_id: string | null; session_id: string };
/** one gate-run verification: what ran, where, on which tree, and how it ended. */
export type VerifyReceipt = {
  verify_id: string;
  root: string;
  tree_key: string;
  command: string;
  passed: boolean;
};
/** any JSON object found in the ledger file; rows the gate writes carry `ts` and `event`. */
export type LedgerRow = Record<string, unknown>;
export type LedgerSummary = {
  chains: number;
  resolved: number;
  capHits: number;
  capHitRate: number;
  continuations: number;
  releasedWithFailures: number;
  releasedByReason: Record<string, number>;
  inlineFlags: number;
  no_git_runs: number;
  byRule: Record<string, number>;
  inlineByRule: Record<string, number>;
  malformedLines: number;
};
/** the extension root adds the `LedgerEnvelope` to its rows; CLI rows (manual lease release) carry none. */
export interface Ledger {
  readonly path: string;
  append(event: string, fields: Record<string, unknown>): void;
  /** reads `path` when given (`gate-checker stats --ledger`), else the configured ledger. */
  read(path?: string): { records: LedgerRow[]; malformedLines: number };
  summarize(read: { records: LedgerRow[]; malformedLines: number }): LedgerSummary;
}
/** the record_frustration tool's arguments, as the model sends them. */
export type FrustrationInput = {
  agent_id: string;
  primary_goal: string;
  complaint: string;
  type: string;
  severity: string;
  evidence: unknown[];
};
export type FrustrationRecord = FrustrationInput & {
  ts: string;
  request_id: string;
  session_file: string;
  session_id: string;
  /** absent on rows written before the field existed; stats counts those as `legacy`. */
  source?: "agent" | "auto";
  repo_root?: string;
  cwd?: string;
};
/**
 * @cc [label:product] gate.frustrations
 * The scratchpad validates every record against the fixed and project taxonomy, sets the trusted fields
 * (session, request, source, cwd) itself, and never lets caller input override them. A record without a
 * request is refused with "request_id is required".
 */
export interface Frustrations {
  readonly path: string;
  taxonomy(repoRoot: string | null): { types: string[]; severities: string[] };
  record(
    input: unknown,
    trusted: {
      sessionFile: string;
      sessionId: string;
      requestId: string | null;
      repoRoot: string | null;
      cwd: string;
    },
  ):
    | { ok: true; record: FrustrationRecord }
    | { ok: false; stage: "validation" | "append"; error: string };
  /** rows as stored; old rows may hold any JSON in `repo_root` and `cwd`, and are returned unchanged. */
  read(path?: string): { records: StoredFrustration[]; malformedLines: number };
}
/** a scratchpad row read back from disk. */
export type StoredFrustration = Omit<FrustrationRecord, "repo_root" | "cwd"> & {
  repo_root?: unknown;
  cwd?: unknown;
};

// ---------------------------------------------------------------------------------------------- leases

/** schema 2, as stored in the lease file. */
export type LeaseRecord = {
  schema: 2;
  acquired: true;
  scope: "worktree";
  path: string;
  token: string;
  repo_root: string;
  common_dir: string;
  owner_id: string;
  request_id: string;
  session_id: string;
  session_file: string;
  agent_id: string | null;
  tool_call_id: string;
  tool_name: string;
  target: string | null;
  fence: number;
  pid: number;
  acquired_at: number;
  heartbeat_at: number;
};
/**
 * `gate-checker lease status --json` prints this shape. `record` is the valid lease when `held`, and the
 * raw initializer claim or unreadable record, as found, when `initializing` or `malformed`.
 */
export type LeaseStatus = {
  status: "free" | "held" | "initializing" | "malformed";
  stale: boolean;
  record: LeaseRecord | Record<string, unknown> | null;
  reason: string | null;
  data_path: string;
  age_ms: number | null;
  heartbeat_age_ms: number | null;
  pid_alive: boolean;
};
/**
 * @cc [label:product] gate.worktree-lease
 * One cooperative lease per git work tree, stored under its common dir: election is atomic, every holder
 * carries a fence that grows, and a release or stale recovery removes the lease only while it still holds
 * the token it read.
 */
export interface WorktreeLease {
  inspect(cwd: string): LeaseStatus;
  acquire(
    request: Omit<
      LeaseRecord,
      | "schema"
      | "acquired"
      | "scope"
      | "path"
      | "token"
      | "repo_root"
      | "common_dir"
      | "fence"
      | "pid"
      | "acquired_at"
      | "heartbeat_at"
    > & {
      cwd: string;
      waitMs: number;
    },
  ): Promise<
    | { acquired: true; record: LeaseRecord; recovered: boolean }
    | (LeaseStatus & { acquired: false; waited_ms: number })
  >;
  release(record: LeaseRecord): boolean;
  releaseStale(record: LeaseRecord): boolean;
  format(
    status: LeaseStatus,
    options?: { cwd?: string; waitedMs?: number; relation?: string },
  ): string;
  /** the identity and timing fields every lease ledger row carries. */
  fields(record: LeaseRecord): Record<string, unknown>;
}
/**
 * @cc [label:product] gate.mutation-lease
 * Only `edit`, `write` and bash commands that remove or move files take the worktree lease; it drops at
 * each call's tool_execution_end. A child blocked only by an ancestor session's lease proceeds.
 */
export interface MutationLease {
  /** the block reason when a lease conflict stops the call, or null when it may run. */
  onToolCall(call: ToolCall, context: ExtensionContext): Promise<string | null>;
  onToolEnd(end: ToolEnd): void;
  releaseAll(reason: string): void;
  releaseStaleSession(
    repoRoot: string | null,
    sessionFile: string | null | undefined,
    reason: string,
  ): void;
  /** the `/gates lease` subcommand: status, on or off for this session. */
  command(args: string, context: ExtensionContext): Promise<void>;
}
export type MutationLeaseGate = {
  enabled(): boolean;
  requestId(): string | null;
  repoRoot(): string | null;
  record(event: string, fields: Record<string, unknown>): void;
};

// ---------------------------------------------------------------------------------------------- replay engine

export interface Replay {
  readonly recordsPath: string;
  /**
   * judge a rule against its recorded cases and print the report through `io` with the legacy streams;
   * writes a record only when every case matched. `code` is the `gate-checker replay` exit code.
   */
  run(
    rule: ReplayRule,
    io: CliIo,
    casesPath?: string,
  ): Promise<{ report: ReplayReport | null; code: 0 | 1 | 2 }>;
  standing(): ReplayStanding | Unknown;
}

// ---------------------------------------------------------------------------------------------- factories & roots

/** `config.ts` exports createConfigStore; `policy.ts` exports createPolicy. */
export type CreateConfigStore = (env: Env) => ConfigStore;
export type CreatePolicy = (level: Level, standing: ReplayStanding) => Policy;
/** `scope.ts` exports createScope; `risks.ts` exports auditRisks. */
export type CreateScope = () => Scope;
export type AuditRisks = (scope: AuditScope) => RiskFinding[];
/** `evidence.ts` exports createEvidence; `provenance.ts` exports provenance. */
export type CreateEvidence = () => Evidence;
/** `rules/index.ts` exports createRules. */
export type CreateRules = (env: Env) => Rules;
/** `commands.ts` exports commands. */
export type CreateCommands = () => Commands;
/** `journal.ts` exports journal. */
/** `ledger.ts` exports createLedger; `frustrations.ts` exports createFrustrations. */
export type CreateLedger = (env: Env) => Ledger;
export type CreateFrustrations = (env: Env) => Frustrations;
/** `lease.ts` exports worktreeLease; `mutation-lease.ts` exports createMutationLease. */
export type CreateMutationLease = (
  gate: MutationLeaseGate,
  lease: WorktreeLease,
  env: Env,
) => MutationLease;
/** `replay.ts` exports createReplay. */
export type CreateReplay = (env: Env, catalog: ReplayCatalog) => Replay;

/** what `extension.ts` takes; `index.ts` builds it once per extension load. */
export interface GateModules {
  env: Env;
  config: ConfigStore;
  createPolicy: CreatePolicy;
  scope: Scope;
  auditRisks: AuditRisks;
  evidence: Evidence;
  provenance: Provenance;
  rules: Rules;
  commands: Commands;
  journal: Journal;
  ledger: Ledger;
  frustrations: Frustrations;
  lease: WorktreeLease;
  createMutationLease: (gate: MutationLeaseGate) => MutationLease;
  replay: Replay;
}
/** `extension.ts` exports registerGates. */
export type RegisterGates = (pi: ExtensionAPI, modules: GateModules) => void;

/** what `cli.ts` takes; `bin.ts` builds it. */
export interface GateCliModules {
  scope: Scope;
  auditRisks: AuditRisks;
  rules: Rules;
  ledger: Ledger;
  frustrations: Frustrations;
  lease: WorktreeLease;
  replay: Replay;
}
export type CliIo = { out(line: string): void; err(line: string): void };
/** `cli.ts` exports runGateCli; it returns the process exit code. */
export type RunGateCli = (
  argv: readonly string[],
  modules: GateCliModules,
  io: CliIo,
) => Promise<number>;

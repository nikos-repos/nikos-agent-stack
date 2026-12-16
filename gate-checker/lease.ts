/**
 * The worktree lease on disk: the atomic election, the growing fence, the status a caller reads and the
 * token-checked release. `mutation-lease.ts` decides which tool calls take it.
 */
import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  textOf,
  type LeaseRecord,
  type LeaseStatus,
  type RepoIdentity,
  type WorktreeLease,
} from "./contract.ts";
import { repoIdentity } from "./git.ts";

const pollIntervalMs = 50;
const pollJitterMs = 5;
const defaultAcquisitionWaitMs = 5_000;
const staleHeartbeatMs = 30_000;
const deadPidGraceMs = 2_000;

type LeaseRequest = Parameters<WorktreeLease["acquire"]>[0];
type AcquireResult = Awaited<ReturnType<WorktreeLease["acquire"]>>;

/**
 * @cc [label:product] gate.lease-inspect-hint
 * Every lease message ends with a status command that runs this package's own `bin.ts` through `bun`, so it works
 * on an omp plugin install, which puts no `gate-checker` command on PATH. Assumes `bun` is on PATH, as the README
 * requires.
 */
const leaseStatusCommand = `bun ${shellQuote(fileURLToPath(new URL("./bin.ts", import.meta.url)))} lease status`;

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}
type FormatOptions = NonNullable<Parameters<WorktreeLease["format"]>[1]>;
/** the operation fields a holder stamps into its record. */
type Operation = Pick<
  LeaseRecord,
  | "owner_id"
  | "request_id"
  | "session_id"
  | "session_file"
  | "agent_id"
  | "tool_call_id"
  | "tool_name"
  | "target"
  | "pid"
>;
type LeasePaths = {
  parent: string;
  path: string;
  dataPath: string;
  initializationPath: string;
  claimsPath: string;
};
/** the initialization marker and election claims share one shape. */
type Claim = { token: string; pid: number; claimed_at: number };
type Candidate = { claimPath: string; record: Claim };
/** a published election claim; `won` once its claim holds the winner link. */
type Election = Candidate & {
  dataPath: string;
  claimsPath: string;
  winnerPath: string;
  won: boolean;
};
/** what the lease file held when read: nothing, an unreadable record with its reason, or a valid lease. */
type Stored =
  | { kind: "missing"; record: null; reason: null }
  | { kind: "malformed"; record: unknown; reason: string }
  | { kind: "v2"; record: LeaseRecord; reason: null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]";
const nonempty = (value: unknown): value is string =>
  Object.prototype.toString.call(value) === "[object String]" && String(value).trim().length > 0;
const errorCode = (error: unknown): string =>
  textOf((error as { code?: unknown } | null | undefined)?.code ?? "").toLowerCase();

function nextDelay(): number {
  return Math.max(1, Math.round(pollIntervalMs + (Math.random() * 2 - 1) * pollJitterMs));
}
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "eperm";
  }
}
function leasePaths(scope: RepoIdentity): LeasePaths {
  const parent = join(scope.common_dir, "omp-gates", "leases");
  const path = join(parent, scope.key);
  const dataPath = join(path, "lease.json");
  return {
    parent,
    path,
    dataPath,
    initializationPath: join(path, "lease.init"),
    claimsPath: `${dataPath}.claims`,
  };
}
function requiredString(
  request: LeaseRequest,
  name: "owner_id" | "request_id" | "session_id" | "session_file" | "tool_call_id" | "tool_name",
): string {
  const value = request[name];
  if (!nonempty(value)) throw new Error(`lease ${name} is required`);
  return value;
}
function operationOf(request: LeaseRequest): Operation {
  const agentId = request.agent_id ?? null;
  if (agentId !== null && !nonempty(agentId))
    throw new Error("lease agent_id must be a non-empty string or null");
  const target = request.target ?? null;
  if (target !== null && !nonempty(target))
    throw new Error("lease target must be a non-empty string or null");
  return {
    owner_id: requiredString(request, "owner_id"),
    request_id: requiredString(request, "request_id"),
    session_id: requiredString(request, "session_id"),
    session_file: requiredString(request, "session_file"),
    agent_id: agentId,
    tool_call_id: requiredString(request, "tool_call_id"),
    tool_name: requiredString(request, "tool_name"),
    target,
    pid: process.pid,
  };
}
const requiredFields = [
  "repo_root",
  "common_dir",
  "path",
  "token",
  "owner_id",
  "request_id",
  "session_id",
  "session_file",
  "tool_call_id",
  "tool_name",
] as const;
/** why a parsed lease file is not a schema 2 lease, or null when it is one. */
function invalidReason(record: unknown): string | null {
  if (!isRecord(record)) return "lease record must be an object";
  if (record.schema !== 2) return "lease record schema must be 2";
  if (record.acquired !== true) return "lease record acquired must be true";
  if (record.scope !== "worktree") return "lease record scope must be worktree";
  for (const field of requiredFields)
    if (!nonempty(record[field])) return `lease record ${field} is required`;
  if (record.agent_id !== null && !nonempty(record.agent_id))
    return "lease record agent_id must be a non-empty string or null";
  if (record.target !== null && !nonempty(record.target))
    return "lease record target must be a non-empty string or null";
  if (!Number.isSafeInteger(record.fence) || (record.fence as number) < 1)
    return "lease record fence must be a positive integer";
  if (!Number.isSafeInteger(record.pid) || (record.pid as number) < 1)
    return "lease record pid must be a positive integer";
  if (!Number.isFinite(record.acquired_at)) return "lease record acquired_at must be finite";
  if (!Number.isFinite(record.heartbeat_at)) return "lease record heartbeat_at must be finite";
  if ((record.heartbeat_at as number) < (record.acquired_at as number))
    return "lease record heartbeat_at cannot precede acquired_at";
  return null;
}
function readRecord(dataPath: string): Stored {
  let source: string;
  try {
    source = readFileSync(dataPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "enoent") return { kind: "missing", record: null, reason: null };
    throw error;
  }
  let record: unknown;
  try {
    record = JSON.parse(source);
  } catch (error) {
    return {
      kind: "malformed",
      record: null,
      reason: `lease record json is malformed: ${(error as Error).message}`,
    };
  }
  const reason = invalidReason(record);
  return reason === null
    ? { kind: "v2", record: record as LeaseRecord, reason }
    : { kind: "malformed", record, reason };
}
function readClaim(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    if (["enoent", "eisdir", "enotdir"].includes(errorCode(error))) return null;
    throw error;
  }
}
function validClaim(record: unknown): record is Claim {
  return (
    isRecord(record) &&
    nonempty(record.token) &&
    Number.isSafeInteger(record.pid) &&
    (record.pid as number) > 0 &&
    Number.isFinite(record.claimed_at)
  );
}
function sameClaim(current: unknown, expected: unknown): current is Claim {
  return (
    validClaim(current) &&
    validClaim(expected) &&
    current.token === expected.token &&
    current.pid === expected.pid &&
    current.claimed_at === expected.claimed_at
  );
}
const identityFields: (keyof LeaseRecord)[] = [
  "schema",
  "acquired",
  "scope",
  "repo_root",
  "common_dir",
  "path",
  "token",
  "fence",
  "owner_id",
  "request_id",
  "session_id",
  "session_file",
  "agent_id",
  "tool_call_id",
  "tool_name",
  "target",
  "pid",
  "acquired_at",
];
function displayStatus(value: unknown): string {
  return value === null || value === undefined || value === "" ? "unknown" : textOf(value);
}
function formatAge(value: unknown, suffix = ""): string {
  return Number.isFinite(value)
    ? `${Math.max(0, Number(value) / 1_000).toFixed(1)}s${suffix}`
    : "unknown";
}

function leaseFields(record: LeaseRecord): Record<string, unknown> {
  return {
    path: record.path,
    token: record.token,
    repo_root: record.repo_root,
    common_dir: record.common_dir,
    owner_id: record.owner_id,
    request_id: record.request_id,
    session_id: record.session_id,
    session_file: record.session_file,
    agent_id: record.agent_id,
    tool_call_id: record.tool_call_id,
    tool_name: record.tool_name,
    target: record.target,
    fence: record.fence,
    pid: record.pid,
    acquired_at: record.acquired_at,
    heartbeat_at: record.heartbeat_at,
  };
}

function format(status: LeaseStatus, options: FormatOptions = {}): string {
  const cwd = options.cwd === undefined ? "." : shellQuote(options.cwd);
  const inspect = `inspect with: ${leaseStatusCommand} --cwd ${cwd}`;
  if (status.status === "free") return `worktree mutation lease is free; ${inspect}`;
  if (status.status === "malformed")
    return `malformed lease record at ${displayStatus(status.data_path)}; ${inspect}; do not delete it`;
  if (status.status === "initializing")
    return `worktree mutation lease is initializing; ${inspect}`;
  // a held status carries the valid lease.
  const record = status.record as Record<string, unknown>;
  const waited = Number.isFinite(options.waitedMs) ? Math.max(0, Number(options.waitedMs)) : null;
  const title =
    waited === null
      ? "worktree mutation lease is held"
      : `worktree mutation busy after ${formatAge(waited)}`;
  const relation = nonempty(options.relation) ? options.relation : "unknown";
  return [
    title,
    `agent: ${displayStatus(record.agent_id)}`,
    `session: ${displayStatus(record.session_id)}`,
    `request: ${displayStatus(record.request_id)}`,
    `tool name: ${displayStatus(record.tool_name)}`,
    `target: ${displayStatus(record.target)}`,
    `tool call: ${displayStatus(record.tool_call_id)}`,
    `pid: ${displayStatus(record.pid)}`,
    `age: ${formatAge(status.age_ms)}`,
    `heartbeat age: ${formatAge(status.heartbeat_age_ms, " ago")}`,
    `fence: ${displayStatus(record.fence)}`,
    `relation: ${relation}`,
    inspect,
  ].join("\n");
}
// one status shape: the state, whether it is stale, the record behind it, and what a caller needs to explain it.
function inspectPaths(scope: RepoIdentity, paths: LeasePaths): LeaseStatus {
  const now = Date.now();
  const base: LeaseStatus = {
    status: "free",
    stale: false,
    record: null,
    reason: null,
    data_path: paths.dataPath,
    age_ms: null,
    heartbeat_age_ms: null,
    pid_alive: false,
  };
  let directory = false;
  try {
    directory = statSync(paths.path).isDirectory();
  } catch (error) {
    if (errorCode(error) !== "enoent") throw error;
  }
  if (!directory) return base;
  const stored = readRecord(paths.dataPath);
  if (stored.kind === "missing") {
    const record = readClaim(paths.initializationPath);
    if (!validClaim(record)) return { ...base, status: "initializing", record };
    const ageMs = Math.max(0, now - record.claimed_at);
    const pidAlive = processAlive(record.pid);
    return {
      ...base,
      status: "initializing",
      record,
      age_ms: ageMs,
      pid_alive: pidAlive,
      stale: ageMs >= deadPidGraceMs && !pidAlive,
    };
  }
  if (
    stored.kind !== "v2" ||
    stored.record.repo_root !== scope.repo_root ||
    stored.record.common_dir !== scope.common_dir ||
    stored.record.path !== paths.path
  ) {
    const reason =
      stored.kind === "v2"
        ? "lease record repository identity does not match its directory"
        : stored.reason;
    // reported as found, even when the file parsed to something other than an object.
    return {
      ...base,
      status: "malformed",
      record: stored.record as LeaseStatus["record"],
      reason,
    };
  }
  const record = stored.record;
  const heartbeatAgeMs = Math.max(0, now - record.heartbeat_at);
  return {
    ...base,
    status: "held",
    record,
    age_ms: Math.max(0, now - record.acquired_at),
    heartbeat_age_ms: heartbeatAgeMs,
    pid_alive: processAlive(record.pid),
    stale: heartbeatAgeMs >= staleHeartbeatMs,
  };
}
function nextFence(parent: string, key: string, token: string): number {
  const path = join(parent, `${key}.fence`);
  let source = "";
  try {
    source = readFileSync(path, "utf8").trim();
  } catch (error) {
    if (errorCode(error) !== "enoent") throw error;
  }
  const previous = source ? Number(source) : 0;
  if (!Number.isSafeInteger(previous) || previous < 0)
    throw new Error("lease fence file is malformed");
  const fence = previous + 1;
  if (!Number.isSafeInteger(fence)) throw new Error("lease fence exhausted");
  const temporary = `${path}.${token}.tmp`;
  try {
    writeFileSync(temporary, `${fence}\n`, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return fence;
}
function writeLease(path: string, record: LeaseRecord): void {
  const temporary = `${path}.acquire.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
function publishInitialization(paths: LeasePaths, now: number): Claim | null {
  const token = randomUUID();
  const temporary = `${paths.path}.${process.pid}.${token}.tmp`;
  const pid = process.pid;
  try {
    mkdirSync(temporary);
    writeFileSync(
      join(temporary, "lease.init"),
      `${JSON.stringify({ pid, claimed_at: now, token })}\n`,
      "utf8",
    );
    renameSync(temporary, paths.path);
    return { pid, claimed_at: now, token };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    const code = errorCode(error);
    if (code === "eexist" || code === "enotempty") return null;
    throw error;
  }
}
function removeLeaseDirectory(path: string): boolean {
  const tombstone = `${path}.${process.pid}.${randomUUID()}.released`;
  try {
    renameSync(path, tombstone);
  } catch (error) {
    if (errorCode(error) === "enoent") return false;
    throw error;
  }
  rmSync(tombstone, { recursive: true, force: true });
  return true;
}
function acquireRecord(
  operation: Operation,
  scope: RepoIdentity,
  paths: LeasePaths,
  now: number,
  initialization: Claim,
): LeaseRecord | null {
  const claimed = claimInitialization(initialization, paths);
  if (!claimed) return null;
  try {
    const current = readClaim(paths.initializationPath);
    const stored = readRecord(paths.dataPath);
    if (!claimOwned(claimed) || stored.kind !== "missing" || !sameClaim(current, initialization))
      return null;
    const fence = nextFence(paths.parent, scope.key, initialization.token);
    const record: LeaseRecord = {
      schema: 2,
      acquired: true,
      scope: "worktree",
      repo_root: scope.repo_root,
      common_dir: scope.common_dir,
      path: paths.path,
      token: initialization.token,
      fence,
      ...operation,
      acquired_at: now,
      heartbeat_at: now,
    };
    writeLease(paths.dataPath, record);
    rmSync(paths.initializationPath, { force: true });
    return record;
  } finally {
    releaseClaim(claimed);
  }
}
/** one attempt: the new lease, or null when another holder, initializer or record is in the way. */
function tryAcquire(
  operation: Operation,
  scope: RepoIdentity,
  paths: LeasePaths,
): LeaseRecord | null {
  const now = Date.now();
  mkdirSync(paths.parent, { recursive: true });
  const initialization = publishInitialization(paths, now);
  if (!initialization) return null;
  let record: LeaseRecord | null = null;
  try {
    record = acquireRecord(operation, scope, paths, now, initialization);
    return record;
  } finally {
    if (
      !record &&
      sameClaim(readClaim(paths.initializationPath), initialization) &&
      readRecord(paths.dataPath).kind === "missing"
    )
      removeLeaseDirectory(paths.path);
  }
}
function recoverable(status: LeaseStatus, paths: LeasePaths): boolean {
  if (!status.stale || !status.record) return false;
  return status.status === "initializing"
    ? reclaimInitialization(status.record, paths)
    : releaseStale(status.record as LeaseRecord);
}
/** a non-finite `waitMs` waits the 5 s default; a malformed record ends the wait at once. */
async function acquire(request: LeaseRequest): Promise<AcquireResult> {
  const { cwd, waitMs } = request;
  const scope = repoIdentity(cwd || ".");
  const paths = leasePaths(scope);
  const operation = operationOf(request);
  // the wait runs on the monotonic clock, so a wall-clock step neither cuts it short nor stretches it.
  const started = performance.now();
  const deadline =
    started + Math.max(0, Number.isFinite(waitMs) ? waitMs : defaultAcquisitionWaitMs);
  const waited = () => Math.round(performance.now() - started);
  let recovered = false;
  for (;;) {
    const record = tryAcquire(operation, scope, paths);
    if (record) return { acquired: true, record, recovered };
    const status = inspectPaths(scope, paths);
    if (status.status === "malformed") return { ...status, acquired: false, waited_ms: waited() };
    if (recoverable(status, paths)) {
      recovered = true;
      continue;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { ...status, acquired: false, waited_ms: waited() };
    await sleep(Math.min(nextDelay(), remaining));
  }
}
function publishClaim(
  claimsPath: string,
  token: string,
  claimedAt: number,
): Candidate | null | false {
  const claimPath = join(claimsPath, token);
  const temporary = join(claimsPath, `.${token}.${process.pid}.${randomUUID()}.tmp`);
  const record: Claim = { token, pid: process.pid, claimed_at: claimedAt };
  let published: Candidate | null | false = null;
  let failure: unknown = null;
  try {
    try {
      mkdirSync(claimsPath);
    } catch (error) {
      if (errorCode(error) !== "eexist") throw error;
    }
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, "utf8");
    linkSync(temporary, claimPath);
    published = { claimPath, record };
  } catch (error) {
    const code = errorCode(error);
    if (code === "eexist") published = null;
    else if (["enoent", "enotdir"].includes(code)) published = false;
    else failure = error;
  }
  // the claims directory may already be gone with its lease; a publication error outranks a cleanup error.
  let cleanup: unknown = null;
  try {
    unlinkSync(temporary);
  } catch (error) {
    if (!["enoent", "enotdir"].includes(errorCode(error))) cleanup = error;
  }
  if (failure) throw failure;
  if (cleanup) throw cleanup;
  return published;
}

function candidateFiles(claimsPath: string): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(claimsPath);
  } catch (error) {
    if (["enoent", "enotdir"].includes(errorCode(error))) return [];
    throw error;
  }
  return names
    .filter((name) => !name.startsWith(".") && !name.endsWith(".tmp"))
    .sort()
    .map((name) => {
      const claimPath = join(claimsPath, name);
      return { claimPath, record: readClaim(claimPath) };
    })
    .filter((claim): claim is Candidate => validClaim(claim.record));
}

function reclaimableClaim(record: unknown, now: number): boolean {
  if (!validClaim(record)) return false;
  const age = Math.max(0, now - record.claimed_at);
  return age >= deadPidGraceMs && !processAlive(record.pid);
}

function claimOwned(claim: Election): boolean {
  return (
    claim.won &&
    sameClaim(readClaim(claim.claimPath), claim.record) &&
    sameClaim(readClaim(claim.winnerPath), claim.record)
  );
}

function releaseClaim(claim: Election): void {
  if (claim.won && sameClaim(readClaim(claim.winnerPath), claim.record))
    rmSync(claim.winnerPath, { force: true });
  if (sameClaim(readClaim(claim.claimPath), claim.record)) rmSync(claim.claimPath, { force: true });
}

function reclaimDeadClaim(claim: Candidate, now: number): void {
  const current = readClaim(claim.claimPath);
  if (!sameClaim(current, claim.record) || !reclaimableClaim(current, now)) return;
  const reread = readClaim(claim.claimPath);
  if (!sameClaim(reread, current) || !reclaimableClaim(reread, now)) return;
  rmSync(claim.claimPath, { force: true });
}

function reclaimDeadWinner(claim: Election, winner: Claim, now: number): boolean {
  if (!reclaimableClaim(winner, now)) return false;
  const reread = readClaim(claim.winnerPath);
  if (!sameClaim(reread, winner) || !reclaimableClaim(reread, now)) return false;
  rmSync(claim.winnerPath, { force: true });
  reclaimDeadClaim({ claimPath: join(claim.claimsPath, winner.token), record: winner }, now);
  return true;
}

function cleanDeadCandidates(claim: Election, now: number): void {
  for (const contender of candidateFiles(claim.claimsPath)) {
    if (contender.claimPath === claim.claimPath) continue;
    if (reclaimableClaim(contender.record, now)) reclaimDeadClaim(contender, now);
  }
}

function electClaim(claim: Election, now: number): boolean {
  for (;;) {
    try {
      linkSync(claim.claimPath, claim.winnerPath);
      claim.won = true;
      cleanDeadCandidates(claim, now);
      return claimOwned(claim);
    } catch (error) {
      const code = errorCode(error);
      if (["enoent", "enotdir"].includes(code)) return false;
      if (code !== "eexist") throw error;
    }
    const winner = readClaim(claim.winnerPath);
    if (sameClaim(winner, claim.record)) {
      claim.won = true;
      return claimOwned(claim);
    }
    if (!validClaim(winner) || !reclaimDeadWinner(claim, winner, now)) return false;
  }
}

function rereadClaimedLease(claim: Election, expected: LeaseRecord): LeaseRecord | null {
  if (!claimOwned(claim)) return null;
  const stored = readRecord(claim.dataPath);
  return stored.kind === "v2" &&
    identityFields.every((field) => stored.record[field] === expected[field])
    ? stored.record
    : null;
}

// publish a claim, win the election, then verify the guarded state; the verified value rides on the claim.
function claimWith<T extends object>(
  dataPath: string,
  verify: (claim: Election) => T | null,
): (Election & { current: T }) | null {
  const claimsPath = `${dataPath}.claims`;
  for (;;) {
    const claimedAt = Date.now();
    const published = publishClaim(claimsPath, randomUUID(), claimedAt);
    if (published === false) return null;
    if (published === null) continue;
    const claim: Election = {
      ...published,
      dataPath,
      claimsPath,
      winnerPath: join(claimsPath, ".winner"),
      won: false,
    };
    try {
      const current = electClaim(claim, claimedAt) ? verify(claim) : null;
      if (!current) {
        releaseClaim(claim);
        return null;
      }
      return { ...claim, current };
    } catch (error) {
      releaseClaim(claim);
      throw error;
    }
  }
}

function claimCurrentLease(lease: LeaseRecord): (Election & { current: LeaseRecord }) | null {
  if (!isRecord(lease) || lease.acquired !== true || !nonempty(lease.path)) return null;
  return claimWith(join(lease.path, "lease.json"), (claim) => rereadClaimedLease(claim, lease));
}

function claimInitialization(
  expected: unknown,
  paths: LeasePaths,
): (Election & { current: Claim }) | null {
  if (!validClaim(expected)) return null;
  return claimWith(paths.dataPath, () => {
    const current = readClaim(paths.initializationPath);
    return readRecord(paths.dataPath).kind === "missing" && sameClaim(current, expected)
      ? current
      : null;
  });
}

function reclaimInitialization(expected: unknown, paths: LeasePaths): boolean {
  const claimed = claimInitialization(expected, paths);
  if (!claimed) return false;
  try {
    const current = readClaim(paths.initializationPath);
    const stored = readRecord(paths.dataPath);
    if (
      !claimOwned(claimed) ||
      stored.kind !== "missing" ||
      !sameClaim(current, claimed.current) ||
      Math.max(0, Date.now() - current.claimed_at) < deadPidGraceMs ||
      processAlive(current.pid)
    )
      return false;
    return removeLeaseDirectory(paths.path);
  } finally {
    releaseClaim(claimed);
  }
}

function release(lease: LeaseRecord): boolean {
  const claimed = claimCurrentLease(lease);
  if (!claimed) return false;
  try {
    const current = rereadClaimedLease(claimed, lease);
    if (!current) return false;
    return removeLeaseDirectory(current.path);
  } finally {
    releaseClaim(claimed);
  }
}

function releaseStale(lease: LeaseRecord): boolean {
  const claimed = claimCurrentLease(lease);
  if (!claimed) return false;
  try {
    const current = rereadClaimedLease(claimed, lease);
    if (!current) return false;
    if (Math.max(0, Date.now() - current.heartbeat_at) < staleHeartbeatMs) return false;
    return removeLeaseDirectory(current.path);
  } finally {
    releaseClaim(claimed);
  }
}

/**
 * Nothing renews a held lease: its heartbeat is its acquisition, so it turns stale 30 s later. An initializer
 * that left only its marker behind turns stale once its pid is dead and 2 s have passed. The next contender
 * reclaims either and reports the acquisition as recovered.
 */
export const worktreeLease: WorktreeLease = {
  inspect(cwd) {
    const scope = repoIdentity(cwd || ".");
    return inspectPaths(scope, leasePaths(scope));
  },
  acquire,
  release,
  releaseStale,
  format,
  fields: leaseFields,
};

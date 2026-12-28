/**
 * The cooperative worktree lease around destructive native tools: which calls take a lease, how long they hold
 * it, and the /gates lease subcommand. `lease.ts` owns the on-disk records and arbitration.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  CreateMutationLease,
  Env,
  LeaseRecord,
  LeaseStatus,
  MutationLeaseGate,
  ToolCall,
  WorktreeLease,
} from "./contract.ts";

type LeaseScope = { cwd: string; target: string | null };
type ActiveOperation = {
  lease: LeaseRecord;
  toolName: string;
  target: string | null;
  generation: number;
};
/** one session's leasing state; every entry point reads and changes it. */
type LeaseState = {
  gate: MutationLeaseGate;
  lease: WorktreeLease;
  env: Env;
  ownerId: string;
  enabled: boolean;
  generation: number;
  active: Map<string, ActiveOperation>;
  pending: Map<string, { ended: boolean }>;
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
function absolutePathPreserving(base: string, child: string): string {
  if (isAbsolute(child)) return child;
  return `${(isAbsolute(base) ? base : resolve(base)).replace(/\/+$/, "")}/${child}`;
}
function missingPath(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
function canonicalPath(path: string): string | null {
  let candidate = isAbsolute(path) ? path : resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(candidate), ...missing);
    } catch (error) {
      if (!missingPath(error)) throw error;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return null;
    missing.unshift(basename(candidate));
    candidate = parent;
  }
}
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function isInternalUri(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed);
}
/**
 * @cc [label:ceiling] destructive-bash-words
 * a bash call takes the lease only when `rm`, `rmdir`, `unlink` or `mv` appears as a word, also after a
 * quote, backslash or path (`git rm`, `xargs rm`, `-exec /bin/rm`, `sh -c 'rm …'`, `\rm`). any other file
 * mutation through bash (redirects, `sed -i`, `find -delete`, `git checkout`, installers) runs unleased;
 * a mention inside a quoted string (`"fix the rm call"`) leases needlessly.
 * until: omp reports which paths a bash call touched.
 */
const destructiveBash = /(?:^|[\s;&|(`'"\\/])(?:rm|rmdir|unlink|mv)(?=[\s;&|)`'"]|$)/;
/** a leading `cd` to one literal path, quoted or bare, and what follows its `&&`, `;` or newline. */
const leadingCd =
  /^\s*cd[ \t]+(?:'([^']+)'|"([^"$`\\]+)"|([^\s;&|<>()$`\\'"*?[\]{}~#]+))[ \t]*(?:&&|;|\n)([\s\S]*)$/;
/** ways the rest of a command can lead back to the checkout without spelling its path. */
const mayReturn = /~|\bHOME\b|\bOLDPWD\b|\.\.|\b(?:cd|pushd)\b|\s-C/;
/** the folder a leading `cd` enters, links resolved, and the rest of the command; null when that `cd` would fail. */
function enteredFolder(command: string, cwd: string): { folder: string; rest: string } | null {
  const match = leadingCd.exec(command);
  if (!match) return null;
  const folder = resolve(cwd, match[1] ?? match[2] ?? match[3]);
  try {
    // the `/.` makes this fail for a file as well as for a folder the shell may not enter.
    accessSync(`${folder}/.`, constants.X_OK);
    return { folder: realpathSync(folder), rest: match[4] };
  } catch {
    return null;
  }
}
/**
 * @cc [label:ceiling] leading-cd-scope
 * a bash call that begins with `cd` to a literal, existing folder counts as started there. it still leases the
 * session's checkout when that folder lies in or above the checkout, or when the rest of the command contains the
 * checkout's path, `~`, `HOME`, `OLDPWD`, `..`, another `cd` or `pushd`, or a `-C` option; some of these lease
 * needlessly. unseen, so unleased: a rest that reaches the checkout through a link, another variable, a glob, a
 * folder above it, or a script it runs. a `cd` anywhere but first, or in any other form, changes nothing.
 * until: omp reports which paths a bash call touched.
 */
function leaseScope(
  call: ToolCall,
  context: ExtensionContext,
  repoRoot: string | null,
): LeaseScope | null {
  const editsFile = call.toolName === "write" || call.toolName === "edit";
  if (
    !repoRoot ||
    (!editsFile && (call.toolName !== "bash" || !destructiveBash.test(call.input.command ?? "")))
  )
    return null;
  const root = canonicalPath(repoRoot);
  if (!root) return null;
  const { input } = call;
  const contextCwd = context.cwd || ".";
  if (editsFile) {
    const declaredPaths = input.paths ?? [input.path];
    if (input.cwd && isInternalUri(input.cwd)) return null;
    const declaredCwd = input.cwd ? absolutePathPreserving(contextCwd, input.cwd) : contextCwd;
    const targets: string[] = [];
    for (const declaredPath of declaredPaths) {
      if (
        !declaredPath ||
        isInternalUri(declaredPath) ||
        /^[A-Za-z]:[\\/]/.test(declaredPath) ||
        declaredPath.startsWith("\\\\")
      )
        continue;
      const target = canonicalPath(absolutePathPreserving(declaredCwd, declaredPath));
      if (target && isInside(root, target)) targets.push(target);
    }
    if (!targets.length) return null;
    return { cwd: root, target: targets.length === 1 ? relative(root, targets[0]) || "." : null };
  }
  const declaredCwd = input.cwd || contextCwd;
  if (
    isInternalUri(declaredCwd) ||
    /^[A-Za-z]:[\\/]/.test(declaredCwd) ||
    declaredCwd.startsWith("\\\\")
  )
    return null;
  const startCwd = absolutePathPreserving(contextCwd, declaredCwd);
  const cwd = canonicalPath(startCwd);
  const declared = cwd && isInside(root, cwd) ? { cwd, target: null } : null;
  const entered = enteredFolder(input.command ?? "", startCwd);
  if (!entered) return declared;
  const { folder, rest } = entered;
  if (isInside(root, folder)) return declared ?? { cwd: root, target: null };
  const mayReachCheckout =
    isInside(folder, root) ||
    mayReturn.test(rest) ||
    [root, repoRoot, contextCwd].some((path) => rest.includes(path));
  return mayReachCheckout ? declared : null;
}
function operationAgentId(sessionFile: string, sessionId: string): string | null {
  if (!existsSync(sessionFile)) return null;
  const name = basename(sessionFile);
  const suffix = name.match(/\.(?:jsonl?|ndjson)$/i)?.[0] ?? "";
  const stem = suffix ? name.slice(0, -suffix.length) : name;
  if (!stem) return null;
  if (suffix && existsSync(`${dirname(sessionFile)}${suffix}`)) return stem;
  return stem === "main" || stem === sessionId || stem.endsWith(`_${sessionId}`) ? "main" : null;
}
function materializedSessionFile(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const resolved = resolve(realpathSync(value));
    return statSync(resolved).isFile() ? resolved : null;
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  }
}
function materializedParentSessionFile(sessionFile: string): string | null {
  const suffix = basename(sessionFile).match(/\.(?:jsonl?|ndjson)$/i)?.[0];
  return suffix ? materializedSessionFile(`${dirname(sessionFile)}${suffix}`) : null;
}
function sessionDescendsFrom(child: string, ancestor: string): boolean {
  let parent = materializedParentSessionFile(child);
  while (parent) {
    if (parent === ancestor) return true;
    parent = materializedParentSessionFile(parent);
  }
  return false;
}
function resolveLeaseRelation(
  currentSessionFile: string | null | undefined,
  holderSessionFile: string | null | undefined,
): "same" | "parent" | "child" | "sibling" | "unknown" {
  if (!holderSessionFile) return "unknown";
  const current = materializedSessionFile(currentSessionFile);
  const holder = materializedSessionFile(holderSessionFile);
  if (!current || !holder) return "unknown";
  if (current === holder) return "same";
  if (sessionDescendsFrom(current, holder)) return "parent";
  if (sessionDescendsFrom(holder, current)) return "child";
  const currentParent = materializedParentSessionFile(current);
  const holderParent = materializedParentSessionFile(holder);
  return currentParent && holderParent && currentParent === holderParent ? "sibling" : "unknown";
}
/** the valid lease a held status carries; null for every other status. */
function heldRecord(status: LeaseStatus): LeaseRecord | null {
  return status.status === "held" ? (status.record as LeaseRecord) : null;
}

function releaseRecord(state: LeaseState, lease: LeaseRecord, reason: string): boolean {
  let released = false;
  let failure: string | undefined;
  try {
    released = state.lease.release(lease);
    if (!released) released = state.lease.release(lease);
  } catch (error) {
    failure = String(error);
  }
  state.gate.record("lease_released", {
    ...state.lease.fields(lease),
    reason,
    released,
    error: failure,
  });
  return released;
}
function releaseOperation(state: LeaseState, toolCallId: string, reason: string): boolean {
  const operation = state.active.get(toolCallId);
  if (!operation) return false;
  state.active.delete(toolCallId);
  for (const other of state.active.values()) if (other.lease === operation.lease) return false;
  return releaseRecord(state, operation.lease, reason);
}
function releaseAll(state: LeaseState, reason: string): void {
  state.generation++;
  for (const id of state.active.keys()) releaseOperation(state, id, reason);
}
function releaseStaleSession(
  state: LeaseState,
  repoRoot: string | null,
  sessionFile: string | null | undefined,
  reason: string,
): void {
  if (!repoRoot || !sessionFile) return;
  try {
    const status = state.lease.inspect(repoRoot);
    const record = heldRecord(status);
    if (!record || !status.stale || record.session_file !== sessionFile) return;
    const fields = state.lease.fields(record);
    state.gate.record("lease_heartbeat_stale", { ...fields, reason, ts: Date.now() });
    const released = state.lease.releaseStale(record);
    state.gate.record("lease_released", { ...fields, reason, released });
    if (released) state.gate.record("lease_recovered", { ...fields, reason, ts: Date.now() });
  } catch (error) {
    state.gate.record("lease_released", {
      reason,
      session_file: sessionFile,
      released: false,
      error: String(error),
    });
  }
}
/** the block reason, or null when the call may run under this generation's lease, a new one, or an ancestor's. */
async function acquireOperation(
  state: LeaseState,
  call: ToolCall,
  context: ExtensionContext,
  scope: LeaseScope,
): Promise<string | null> {
  const sessionId = call.sessionId ?? context.sessionManager.getSessionId();
  const sessionFile = context.sessionManager.getSessionFile() ?? null;
  if (!sessionId || !sessionFile)
    return "mutation lease requires the active session id and session file";
  const metadata = {
    cwd: scope.cwd,
    owner_id: state.ownerId,
    request_id: state.gate.requestId() ?? randomUUID(),
    session_id: sessionId,
    session_file: sessionFile,
    agent_id: operationAgentId(sessionFile, sessionId),
    tool_call_id: call.toolCallId,
    tool_name: call.toolName,
    target: scope.target,
  };
  // a call of the current generation shares that generation's lease.
  const acquisitionGeneration = state.generation;
  let shared: LeaseRecord | undefined;
  for (const operation of state.active.values())
    if (operation.generation === acquisitionGeneration) {
      shared = operation.lease;
      break;
    }
  let lease: LeaseRecord;
  let recovered = false;
  if (shared) lease = shared;
  else {
    let status: LeaseStatus;
    try {
      status = state.lease.inspect(scope.cwd);
    } catch (error) {
      return `mutation lease could not be inspected: ${errorText(error)}`;
    }
    if (
      !status.stale &&
      resolveLeaseRelation(sessionFile, heldRecord(status)?.session_file) === "parent"
    )
      return null;
    state.gate.record("lease_wait_started", { ...metadata, ts: Date.now() });
    const pending = { ended: false };
    state.pending.set(call.toolCallId, pending);
    let result: Awaited<ReturnType<WorktreeLease["acquire"]>>;
    try {
      // unset or unparsable, the wait is NaN, which the lease reads as its default.
      const waitMs = Number(state.env.OMP_GATE_MUTATION_LEASE_WAIT_MS);
      result = await state.lease.acquire({ ...metadata, waitMs });
    } catch (error) {
      return `mutation lease could not be acquired: ${errorText(error)}`;
    } finally {
      if (state.pending.get(call.toolCallId) === pending) state.pending.delete(call.toolCallId);
    }
    if (pending.ended || acquisitionGeneration !== state.generation) {
      if (result.acquired)
        releaseRecord(
          state,
          result.record,
          pending.ended ? "tool_end_before_acquire" : "generation_changed",
        );
      return null;
    }
    if (!result.acquired) {
      const relation = resolveLeaseRelation(sessionFile, heldRecord(result)?.session_file);
      if (relation === "parent") return null;
      const reason = state.lease.format(result, {
        waitedMs: result.waited_ms,
        relation,
        cwd: scope.cwd,
      });
      // acquisition stops early only at a malformed record; any other refusal waited out its window.
      if (result.status !== "malformed")
        state.gate.record("lease_wait_timed_out", { ...metadata, reason, ts: Date.now() });
      return reason;
    }
    lease = result.record;
    recovered = result.recovered;
  }
  state.active.set(call.toolCallId, {
    lease,
    toolName: call.toolName,
    target: scope.target,
    generation: acquisitionGeneration,
  });
  if (shared) return null;
  state.gate.record("lease_acquired", { ...state.lease.fields(lease), recovered, ts: Date.now() });
  if (recovered)
    state.gate.record("lease_recovered", { ...state.lease.fields(lease), ts: Date.now() });
  return null;
}
function statusReport(state: LeaseState, context: ExtensionContext): string {
  const cwd = state.gate.repoRoot() ?? context.cwd;
  const lines = [
    `mutation lease enabled: ${state.enabled ? "on" : "off"}`,
    `owned active operations: ${state.active.size}`,
  ];
  for (const [id, operation] of state.active)
    lines.push(
      `  tool call: ${id} · tool name: ${operation.toolName} · target: ${operation.target ?? "unknown"}`,
    );
  try {
    const status = state.lease.inspect(cwd);
    const relation = resolveLeaseRelation(
      context.sessionManager.getSessionFile(),
      heldRecord(status)?.session_file,
    );
    lines.push(`current holder: ${state.lease.format(status, { relation, cwd })}`);
  } catch (error) {
    lines.push(`current holder: unknown (${errorText(error)})`);
  }
  return lines.join("\n");
}
async function command(state: LeaseState, args: string, context: ExtensionContext): Promise<void> {
  const subcommand = args.trim().toLowerCase() || "status";
  if (subcommand === "status") {
    context.ui.notify(statusReport(state, context), "info");
    return;
  }
  if (subcommand === "on") {
    state.enabled = true;
    context.ui.notify(statusReport(state, context), "info");
    return;
  }
  if (subcommand !== "off") {
    context.ui.notify("usage: /gates lease status|on|off", "error");
    return;
  }
  if (state.active.size) {
    context.ui.notify("cannot disable mutation lease while an operation is active", "error");
    return;
  }
  const cwd = state.gate.repoRoot() ?? context.cwd;
  try {
    const record = heldRecord(state.lease.inspect(cwd));
    if (record?.owner_id === state.ownerId) {
      if (!state.lease.release(record)) {
        context.ui.notify(
          "cannot disable mutation lease: current lease could not be released",
          "error",
        );
        return;
      }
      state.gate.record("lease_manual_release", {
        ...state.lease.fields(record),
        mode: "off",
        ts: Date.now(),
      });
    }
    state.enabled = false;
    context.ui.notify(statusReport(state, context), "info");
  } catch (error) {
    context.ui.notify(`cannot disable mutation lease: ${errorText(error)}`, "error");
  }
}

/**
 * The gate supplies whether it is enabled, the active request, the bound repository and its ledger writer;
 * `OMP_GATE_MUTATION_LEASE` set to 0, false or off starts the session with leasing off, and
 * `OMP_GATE_MUTATION_LEASE_WAIT_MS` bounds each acquisition's wait.
 *
 * @cc [label:product] mutation-lease-tool-span
 * edit, write and destructive bash take the worktree lease in tool_call and drop it at their
 * tool_execution_end, which omp emits for every prepared call: finished, backgrounded, denied, blocked or
 * skipped. a call whose acquisition outlives its tool end or session generation releases it immediately.
 * @cc [label:ceiling] mutation-lease-window
 * the lease is a cooperative timestamp that omp does not enforce. nothing renews a held lease: it goes stale 30s
 * after the turn's first leased tool_call, approval waits and queued calls included, and the next contender
 * reclaims it. every call of one turn reaches tool_call before any of them runs, so calls of the same generation
 * share the first call's lease without rechecking it instead of waiting on themselves, and a turn that runs past
 * 30s can lose exclusivity. a child blocked by an ancestor session's lease proceeds without owning or releasing
 * that lease, immediately when inspection finds a fresh ancestor holder.
 * deletes: heartbeat timers and async-job polling.
 * until: omp reports which paths a bash call touched or offers one central lock for mutations.
 */
export const createMutationLease: CreateMutationLease = (gate, lease, env) => {
  const state: LeaseState = {
    gate,
    lease,
    env,
    ownerId: randomUUID(),
    enabled: !["0", "false", "off"].includes(
      (env.OMP_GATE_MUTATION_LEASE ?? "").trim().toLowerCase(),
    ),
    generation: 0,
    active: new Map(),
    pending: new Map(),
  };
  return {
    async onToolCall(call, context) {
      if (
        !state.enabled ||
        !gate.enabled() ||
        !call.toolCallId ||
        state.active.has(call.toolCallId)
      )
        return null;
      try {
        const scope = leaseScope(call, context, gate.repoRoot());
        return scope ? await acquireOperation(state, call, context, scope) : null;
      } catch (error) {
        return `mutation lease could not be checked: ${errorText(error)}`;
      }
    },
    onToolEnd(end) {
      const pending = state.pending.get(end.toolCallId);
      if (pending) pending.ended = true;
      releaseOperation(state, end.toolCallId, end.isError ? "tool_error" : "tool_result");
    },
    releaseAll: (reason) => releaseAll(state, reason),
    releaseStaleSession: (repoRoot, sessionFile, reason) =>
      releaseStaleSession(state, repoRoot, sessionFile, reason),
    command: (args, context) => command(state, args, context),
  };
};

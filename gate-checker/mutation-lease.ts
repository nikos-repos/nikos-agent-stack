import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve as resolvePath } from "node:path";
import type { ToolInput } from "./index.ts";
import {
  acquirelease,
  formatleasestatus,
  inspectlease,
  leasefields,
  releaselease,
  releasestalelease,
} from "./lease.js";
import { isInside } from "./predicates.js";

// the cooperative worktree lease around destructive native tools: which calls take a lease, how long
// they hold it, and the /gates lease subcommand. lease.js owns the on-disk records and arbitration.

type LeaseRecord = {
  path?: string;
  token?: string;
  owner_id?: string;
  request_id?: string;
  session_id?: string;
  session_file?: string;
  agent_id?: string | null;
  tool_call_id?: string;
  tool_name?: string;
  target?: string | null;
  fence?: number;
  repo_root?: string;
  acquired?: boolean;
  recovered?: boolean;
  status?: string;
  record?: LeaseRecord | null;
  waited_ms?: number;
  timed_out?: boolean;
  error?: string;
};
type LeaseScope = { cwd: string; target: string | null };
type ActiveOperation = {
  lease: LeaseRecord;
  toolName: string;
  target: string | null;
  generation: number;
};
type LeaseStatus = { status?: string; stale?: boolean; record?: LeaseRecord | null };
// a tool call the lease may cover.
type OperationCall = { toolName: string; toolCallId: string; input: ToolInput; sessionId?: string };
type ToolEndNotice = { toolCallId: string; isError: boolean };
function absolutePathPreserving(base: string, child: string): string {
  if (isAbsolute(child)) return child;
  return `${(isAbsolute(base) ? base : resolvePath(base)).replace(/\/+$/, "")}/${child}`;
}
function canonicalPath(path: string): string | null {
  let candidate = isAbsolute(path) ? path : resolvePath(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolvePath(realpathSync(candidate), ...missing);
    } catch (error) {
      if (!missingPath(error)) throw error;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return null;
    missing.unshift(basename(candidate));
    candidate = parent;
  }
}
function missingPath(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
function isInternalUri(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed);
}
function effectiveLeaseInput(toolName: string, input: ToolInput): ToolInput {
  if (toolName !== "edit" || input.path || input.paths) return input;
  const patch = input.input ?? input._input ?? "";
  if (!patch) return input;
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\s*\[([^#\r\n]+)#[0-9a-f]{4}\]\s*$/i.exec(line);
    if (!match) continue;
    const path = match[1].trim().replace(/^(?:'([^']*)'|"([^"]*)")$/, "$1$2");
    if (path) paths.push(path);
  }
  if (!paths.length) return input;
  return paths.length === 1 ? { ...input, path: paths[0], paths } : { ...input, paths };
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
function leaseScope(
  event: OperationCall,
  context: ExtensionContext,
  repoRoot: string | null,
): LeaseScope | null {
  const editsFile = event.toolName === "write" || event.toolName === "edit";
  if (
    !repoRoot ||
    (!editsFile && (event.toolName !== "bash" || !destructiveBash.test(event.input.command ?? "")))
  )
    return null;
  const root = canonicalPath(repoRoot);
  if (!root) return null;
  const input = effectiveLeaseInput(event.toolName, event.input);
  const contextCwd = context.cwd || ".";
  if (editsFile) {
    const declaredPaths = event.toolName === "edit" && input.paths ? input.paths : [input.path];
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
  const cwd = canonicalPath(absolutePathPreserving(contextCwd, declaredCwd));
  return cwd && isInside(root, cwd) ? { cwd, target: null } : null;
}
function operationAgentId(
  sessionFile: string | null | undefined,
  sessionId?: string | null,
): string | null {
  if (!sessionFile || !existsSync(sessionFile)) return null;
  const name = basename(sessionFile);
  const suffix = name.match(/\.(?:jsonl?|ndjson)$/i)?.[0] ?? "";
  const stem = suffix ? name.slice(0, -suffix.length) : name;
  if (!stem) return null;
  if (suffix && existsSync(`${dirname(sessionFile)}${suffix}`)) return stem;
  return stem === "main" || (sessionId && (stem === sessionId || stem.endsWith(`_${sessionId}`)))
    ? "main"
    : null;
}
function materializedSessionFile(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const resolved = resolvePath(realpathSync(value));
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

/**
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
export type MutationLease = {
  // returns the block reason when a lease conflict stops the call, or null when it may run.
  onToolCall(event: OperationCall, context: ExtensionContext): Promise<string | null>;
  onToolEnd(event: ToolEndNotice): void;
  releaseAll(reason: string): void;
  releaseStaleSession(
    repoRoot: string | null,
    sessionFile: string | null | undefined,
    reason: string,
  ): void;
  // the /gates lease subcommand: status, on, or off for this session.
  command(args: string, context: ExtensionContext): Promise<void>;
};

// the gate supplies whether it is enabled, the active request, the bound repository and its ledger writer.
export function createMutationLease(gate: {
  enabled(): boolean;
  requestId(): string | null;
  repoRoot(): string | null;
  record(event: string, fields: Record<string, unknown>): void;
}): MutationLease {
  const leaseOwnerId = randomUUID();
  let leaseEnabled = !["0", "false", "off"].includes(
    (process.env.OMP_GATE_MUTATION_LEASE ?? "").trim().toLowerCase(),
  );
  const activeOperations = new Map<string, ActiveOperation>();
  const pendingAcquisitions = new Map<string, { ended: boolean }>();
  let generation = 0;
  const releaseRecord = (lease: LeaseRecord, reason: string): boolean => {
    let released = false;
    let failure: string | undefined;
    try {
      released = releaselease(lease);
      if (!released) released = releaselease(lease);
    } catch (error) {
      failure = String(error);
    }
    gate.record("lease_released", { ...leasefields(lease), reason, released, error: failure });
    return released;
  };
  const releaseOperation = (toolCallId: string, reason: string): boolean => {
    const operation = activeOperations.get(toolCallId);
    if (!operation) return false;
    activeOperations.delete(toolCallId);
    for (const other of activeOperations.values())
      if (other.lease === operation.lease) return false;
    return releaseRecord(operation.lease, reason);
  };
  const releaseAllOperations = (reason: string): void => {
    generation++;
    for (const id of activeOperations.keys()) releaseOperation(id, reason);
  };
  const releaseStaleSessionLease = (
    repoRoot: string | null,
    sessionFile: string | null | undefined,
    reason: string,
  ): void => {
    if (!repoRoot || !sessionFile) return;
    try {
      const status: LeaseStatus = inspectlease({ cwd: repoRoot });
      const record = status.record;
      if (
        status.status !== "held" ||
        status.stale !== true ||
        !record ||
        record.session_file !== sessionFile
      )
        return;
      gate.record("lease_heartbeat_stale", { ...leasefields(record), reason, ts: Date.now() });
      const released = releasestalelease(record);
      gate.record("lease_released", { ...leasefields(record), reason, released });
      if (released)
        gate.record("lease_recovered", { ...leasefields(record), reason, ts: Date.now() });
    } catch (error) {
      gate.record("lease_released", {
        reason,
        session_file: sessionFile,
        released: false,
        error: String(error),
      });
    }
  };
  const acquireOperation = async (
    event: OperationCall,
    context: ExtensionContext,
    scope: LeaseScope,
  ): Promise<string | null> => {
    const sessionId = event.sessionId ?? context.sessionManager.getSessionId();
    const sessionFile = context.sessionManager.getSessionFile() ?? null;
    if (!sessionId || !sessionFile)
      return "mutation lease requires the active session id and session file";
    const metadata = {
      cwd: scope.cwd,
      owner_id: leaseOwnerId,
      request_id: gate.requestId() ?? randomUUID(),
      session_id: sessionId,
      session_file: sessionFile,
      agent_id: operationAgentId(sessionFile, sessionId),
      tool_call_id: event.toolCallId,
      tool_name: event.toolName,
      target: scope.target,
    };
    const waitMs = Number(process.env.OMP_GATE_MUTATION_LEASE_WAIT_MS);
    const acquisitionOptions = Number.isFinite(waitMs)
      ? { ...metadata, acquisition_wait_ms: Math.max(0, waitMs) }
      : metadata;
    // a call of the current generation shares that generation's lease.
    const acquisitionGeneration = generation;
    let shared: LeaseRecord | undefined;
    for (const operation of activeOperations.values())
      if (operation.generation === acquisitionGeneration) {
        shared = operation.lease;
        break;
      }
    let result: LeaseRecord;
    if (shared) result = shared;
    else {
      let status: LeaseStatus;
      try {
        status = inspectlease({ cwd: scope.cwd });
      } catch (error) {
        return `mutation lease could not be inspected: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (
        status.status === "held" &&
        status.stale === false &&
        resolveLeaseRelation(sessionFile, status.record?.session_file) === "parent"
      )
        return null;
      gate.record("lease_wait_started", { ...metadata, ts: Date.now() });
      const pending = { ended: false };
      pendingAcquisitions.set(event.toolCallId, pending);
      try {
        result = await acquirelease(acquisitionOptions);
      } catch (error) {
        return `mutation lease could not be acquired: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        if (pendingAcquisitions.get(event.toolCallId) === pending)
          pendingAcquisitions.delete(event.toolCallId);
      }
      if (pending.ended || acquisitionGeneration !== generation) {
        if (result.acquired === true)
          releaseRecord(result, pending.ended ? "tool_end_before_acquire" : "generation_changed");
        return null;
      }
      if (result.acquired !== true) {
        const relation =
          result.status === "held"
            ? resolveLeaseRelation(sessionFile, result.record?.session_file)
            : "unknown";
        if (relation === "parent") return null;
        const reason = formatleasestatus(result, {
          waited_ms: result.waited_ms ?? 0,
          relation,
          cwd: scope.cwd,
        });
        if (result.timed_out === true)
          gate.record("lease_wait_timed_out", { ...metadata, reason, ts: Date.now() });
        return reason;
      }
    }
    activeOperations.set(event.toolCallId, {
      lease: result,
      toolName: event.toolName,
      target: scope.target,
      generation: acquisitionGeneration,
    });
    if (shared) return null;
    gate.record("lease_acquired", {
      ...leasefields(result),
      recovered: result.recovered,
      ts: Date.now(),
    });
    if (result.recovered === true)
      gate.record("lease_recovered", { ...leasefields(result), ts: Date.now() });
    return null;
  };
  const leaseStatusReport = (context: ExtensionContext): string => {
    const cwd = gate.repoRoot() ?? context.cwd;
    const lines = [
      `mutation lease enabled: ${leaseEnabled ? "on" : "off"}`,
      `owned active operations: ${activeOperations.size}`,
    ];
    for (const [id, operation] of activeOperations)
      lines.push(
        `  tool call: ${id} · tool name: ${operation.toolName} · target: ${operation.target ?? "unknown"}`,
      );
    try {
      const status: LeaseStatus = inspectlease({ cwd });
      const formatted = formatleasestatus(status, {
        relation:
          status.status === "held"
            ? resolveLeaseRelation(
                context.sessionManager.getSessionFile(),
                status.record?.session_file,
              )
            : "unknown",
        cwd,
      });
      lines.push(`current holder: ${formatted}`);
    } catch (error) {
      lines.push(
        `current holder: unknown (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return lines.join("\n");
  };
  const command = async (args: string, context: ExtensionContext): Promise<void> => {
    const subcommand = args.trim().toLowerCase() || "status";
    if (subcommand === "status") {
      context.ui.notify(leaseStatusReport(context), "info");
      return;
    }
    if (subcommand === "on") {
      leaseEnabled = true;
      context.ui.notify(leaseStatusReport(context), "info");
      return;
    }
    if (subcommand !== "off") {
      context.ui.notify("usage: /gates lease status|on|off", "error");
      return;
    }
    if (activeOperations.size) {
      context.ui.notify("cannot disable mutation lease while an operation is active", "error");
      return;
    }
    const cwd = gate.repoRoot() ?? context.cwd;
    try {
      const status: LeaseStatus = inspectlease({ cwd });
      const record = status.record;
      if (status.status === "held" && record?.owner_id === leaseOwnerId) {
        const released = releaselease(record);
        if (!released) {
          context.ui.notify(
            "cannot disable mutation lease: current lease could not be released",
            "error",
          );
          return;
        }
        gate.record("lease_manual_release", {
          ...leasefields(record),
          mode: "off",
          ts: Date.now(),
        });
      }
      leaseEnabled = false;
      context.ui.notify(leaseStatusReport(context), "info");
    } catch (error) {
      context.ui.notify(
        `cannot disable mutation lease: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };

  return {
    async onToolCall(event, context) {
      if (
        !leaseEnabled ||
        !gate.enabled() ||
        !event.toolCallId ||
        activeOperations.has(event.toolCallId)
      )
        return null;
      try {
        const scope = leaseScope(event, context, gate.repoRoot());
        return scope ? await acquireOperation(event, context, scope) : null;
      } catch (error) {
        return `mutation lease could not be checked: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    onToolEnd(event) {
      const pending = pendingAcquisitions.get(event.toolCallId);
      if (pending) pending.ended = true;
      releaseOperation(event.toolCallId, event.isError ? "tool_error" : "tool_result");
    },
    releaseAll: releaseAllOperations,
    releaseStaleSession: releaseStaleSessionLease,
    command,
  };
}

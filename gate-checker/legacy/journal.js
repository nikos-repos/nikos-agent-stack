import { isRecord, isText, nonempty } from "./predicates.js";

export const journal_type = "omp.gate-checker.journal";
export const journal_version = 1;
/**
 * @typedef {{ status: "idle" | "active" | "terminal" | "recovery_required", reason: string | null,
 *   request_id: string | null, repo_root: string | null, baseline_sha: string | null, baseline_dirty: string[],
 *   baseline_snapshots_hash: string | null, policy_fingerprint: string | null, continuation: number, failure_hash: string | null,
 *   verify_ids: string[], unreadable_snapshots: UnreadableSnapshot[], outcome: string | null, release_reason: string | null }} JournalState
 * @typedef {{ path: string, error: string }} UnreadableSnapshot
 */
/** @type {JournalState} */
const idle = {
  status: "idle",
  reason: null,
  request_id: null,
  repo_root: null,
  baseline_sha: null,
  baseline_dirty: [],
  baseline_snapshots_hash: null,
  policy_fingerprint: null,
  continuation: 0,
  failure_hash: null,
  verify_ids: [],
  unreadable_snapshots: [],
  outcome: null,
  release_reason: null,
};
/**
 * @param {string} reason
 * @param {Pick<JournalState, "request_id" | "repo_root" | "baseline_sha">} identity
 * @returns {JournalState}
 */
function recovery(reason, identity = idle) {
  const { request_id, repo_root, baseline_sha } = identity;
  return { ...idle, status: "recovery_required", reason, request_id, repo_root, baseline_sha };
}
const valid = (event) =>
  isRecord(event) &&
  event.version === journal_version &&
  isText(event.kind) &&
  isText(event.request_id) &&
  event.request_id.length > 0;

/** @returns {JournalState} */
function reduceevent(state, event) {
  const active = state.status === "active" ? state : idle;
  if (!valid(event))
    return recovery("malformed journal event", event?.kind === "request_start" ? idle : active);
  if (event.kind === "request_start") {
    const baseline = {
      request_id: event.request_id,
      repo_root: isText(event.repo_root) ? event.repo_root : null,
      baseline_sha: isText(event.baseline_sha) ? event.baseline_sha : null,
    };
    if (
      !isText(event.repo_root) ||
      !Array.isArray(event.baseline_dirty) ||
      !isText(event.policy_fingerprint)
    )
      return recovery("invalid request baseline", baseline);
    return {
      status: "active",
      reason: null,
      ...baseline,
      baseline_dirty: event.baseline_dirty.filter(isText),
      baseline_snapshots_hash: isText(event.baseline_snapshots_hash)
        ? event.baseline_snapshots_hash
        : null,
      policy_fingerprint: event.policy_fingerprint,
      continuation: 0,
      failure_hash: null,
      verify_ids: [],
      unreadable_snapshots: [],
      outcome: null,
      release_reason: null,
    };
  }
  if (state.status !== "active" || event.request_id !== state.request_id)
    return recovery("journal event does not match an active request", active);
  if (event.kind === "continuation") {
    if (!Number.isInteger(event.continuation) || event.continuation < 1)
      return recovery("invalid continuation event", state);
    return {
      ...state,
      continuation: event.continuation,
      failure_hash: isText(event.failure_hash) ? event.failure_hash : null,
    };
  }
  if (event.kind === "repository_bound") {
    if (
      !isText(event.repo_root) ||
      !isText(event.baseline_sha) ||
      !Array.isArray(event.baseline_dirty) ||
      (event.policy_fingerprint !== undefined && !isText(event.policy_fingerprint))
    )
      return recovery("invalid repository binding", state);
    return {
      ...state,
      repo_root: event.repo_root,
      baseline_sha: event.baseline_sha,
      baseline_dirty: event.baseline_dirty.filter(isText),
      baseline_snapshots_hash: isText(event.baseline_snapshots_hash)
        ? event.baseline_snapshots_hash
        : null,
      policy_fingerprint: event.policy_fingerprint ?? state.policy_fingerprint,
    };
  }
  if (event.kind === "snapshot_unreadable") {
    if (!isText(event.path) || !event.path || !isText(event.error) || !event.error)
      return recovery("invalid unreadable snapshot event", state);
    return {
      ...state,
      unreadable_snapshots: [
        ...state.unreadable_snapshots,
        { path: event.path, error: event.error },
      ],
    };
  }
  if (event.kind === "verify") {
    const hasReceipt =
      "root" in event || "tree_key" in event || "command" in event || "passed" in event;
    const validReceipt = hasReceipt
      ? nonempty(event.root) &&
        nonempty(event.tree_key) &&
        nonempty(event.command) &&
        typeof event.passed === "boolean" &&
        event.outcome === (event.passed ? "passed" : "failed")
      : nonempty(event.outcome) && nonempty(event.tree_fingerprint);
    if (!nonempty(event.verify_id) || !validReceipt) return recovery("invalid verify event", state);
    return { ...state, verify_ids: [...state.verify_ids, event.verify_id] };
  }
  if (event.kind === "terminal") {
    if (!isText(event.outcome)) return recovery("invalid terminal event", state);
    return {
      ...state,
      status: "terminal",
      outcome: event.outcome,
      release_reason: isText(event.release_reason) ? event.release_reason : null,
    };
  }
  return recovery(`unknown journal event: ${event.kind}`, state);
}

/**
 * @cc [label:product] gate.journal-baseline-reference
 * Active requests require a snapshot-blob hash; an active request without one recovers instead of restoring
 * partial evidence. Completed requests stay terminal whatever baseline they carry.
 * A repository binding updates the policy fingerprint when present; older binding events retain it.
 * @cc [label:product] gate.journal-request-boundary
 * Every request_start opens a fresh request: neither an open request nor a recovery before it carries over.
 * A recovery holds the rest of its own request. The gate closes a request it still tracks as superseded before the
 * next start; a request a restore dropped as unrestorable stays open in the journal until a later start replaces it.
 * @cc [label:product] gate.journal-verify-receipt
 * Verify events restore receipt ids, not cached passes. Events with the older outcome and tree fingerprint,
 * including interrogation entries, remain readable; a partial new receipt requires recovery.
 * @returns {JournalState}
 */
export function reducejournal(events) {
  if (!Array.isArray(events)) return recovery("malformed journal event");
  let state = idle;
  for (const event of events)
    if (state.status !== "recovery_required" || (isRecord(event) && event.kind === "request_start"))
      state = reduceevent(state, event);
  if (state.status === "active" && !state.baseline_snapshots_hash)
    return recovery("request baseline snapshot blob is missing; start a fresh request", state);
  return state;
}

/** @returns {JournalState} */
export function journalfrombranch(branch) {
  if (!Array.isArray(branch)) return reducejournal([]);
  return reducejournal(
    branch
      .filter(
        (entry) => isRecord(entry) && entry.type === "custom" && entry.customType === journal_type,
      )
      .map((entry) => entry.data),
  );
}

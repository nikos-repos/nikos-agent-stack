import { isRecord, isText } from "./predicates.js";

export const journal_type = "omp.gate-checker.journal";
export const journal_version = 1;
/**
 * @typedef {{ status: "idle" | "active" | "terminal" | "recovery_required", reason: string | null,
 *   request_id: string | null, repo_root: string | null, baseline_sha: string | null, baseline_dirty: string[],
 *   baseline_snapshots_hash: string | null, policy_fingerprint: string | null, continuation: number, failure_hash: string | null,
 *   verify_ids: string[], outcome: string | null, release_reason: string | null }} JournalState
 */
/** @type {JournalState} */
const idle = {
  status: "idle", reason: null, request_id: null, repo_root: null, baseline_sha: null, baseline_dirty: [],
  baseline_snapshots_hash: null, policy_fingerprint: null, continuation: 0, failure_hash: null, verify_ids: [],
  outcome: null, release_reason: null,
};
/** @returns {JournalState} */
const recovery = (reason) => ({ ...idle, status: "recovery_required", reason });
const valid = (event) => isRecord(event) && event.version === journal_version && isText(event.kind) && isText(event.request_id) && event.request_id.length > 0;

/**
 * @cc [label:product] gate.journal-baseline-reference
 * Active requests require a snapshot-blob hash; legacy inline baselines recover instead of restoring partial evidence.
 * Completed legacy requests remain terminal under journal version 1.
 * @returns {JournalState}
 */
export function reducejournal(events) {
  let state = idle;
  if (!Array.isArray(events)) return recovery("malformed journal event");
  // only the latest request matters: a request left open by a crash must not poison every later restore.
  const latest = events.findLastIndex((event) => isRecord(event) && event.kind === "request_start");
  for (const event of events.slice(Math.max(0, latest))) {
    if (!valid(event)) return recovery("malformed journal event");
    if (event.kind === "request_start") {
      if (!isText(event.repo_root) || !Array.isArray(event.baseline_dirty) || !isText(event.policy_fingerprint))
        return recovery("invalid request baseline");
      state = {
        status: "active", reason: null, request_id: event.request_id, repo_root: event.repo_root,
        baseline_sha: isText(event.baseline_sha) ? event.baseline_sha : null,
        baseline_dirty: event.baseline_dirty.filter(isText),
        baseline_snapshots_hash: isText(event.baseline_snapshots_hash) ? event.baseline_snapshots_hash : null,
        policy_fingerprint: event.policy_fingerprint, continuation: 0, failure_hash: null,
        verify_ids: [], outcome: null, release_reason: null,
      };
      continue;
    }
    if (state.status !== "active" || event.request_id !== state.request_id)
      return recovery("journal event does not match an active request");
    if (event.kind === "continuation") {
      if (!Number.isInteger(event.continuation) || event.continuation < 1) return recovery("invalid continuation event");
      state = { ...state, continuation: event.continuation, failure_hash: isText(event.failure_hash) ? event.failure_hash : null };
    } else if (event.kind === "repository_bound") {
      if (!isText(event.repo_root) || !isText(event.baseline_sha) || !Array.isArray(event.baseline_dirty))
        return recovery("invalid repository binding");
      state = { ...state, repo_root: event.repo_root, baseline_sha: event.baseline_sha,
        baseline_dirty: event.baseline_dirty.filter(isText),
        baseline_snapshots_hash: isText(event.baseline_snapshots_hash) ? event.baseline_snapshots_hash : null };
    } else if (event.kind === "verify") {
      if (!isText(event.verify_id)) return recovery("invalid verify event");
      state = { ...state, verify_ids: [...state.verify_ids, event.verify_id] };
    } else if (event.kind === "terminal") {
      if (!isText(event.outcome)) return recovery("invalid terminal event");
      state = { ...state, status: "terminal", outcome: event.outcome,
        release_reason: isText(event.release_reason) ? event.release_reason : null };
    } else return recovery(`unknown journal event: ${event.kind}`);
  }
  if (state.status === "active" && !state.baseline_snapshots_hash)
    return recovery("request baseline snapshot blob is missing; start a fresh request");
  return state;
}

/** @returns {JournalState} */
export function journalfrombranch(branch) {
  if (!Array.isArray(branch)) return reducejournal([]);
  return reducejournal(branch.filter((entry) => isRecord(entry) && entry.type === "custom" && entry.customType === journal_type).map((entry) => entry.data));
}

import type { HookPhase } from "./contract.ts";

/**
 * Every machine-readable failure code. The first four are the CLI's `--json` error codes; each other code
 * names one condition a caller branches on, so no caller matches error text.
 */
export type OmnipotenceErrorCode =
  | "usage_error"
  | "validation_error"
  | "state_conflict"
  | "operational_error"
  // a run or effect fence moved on: Store effect writes and checks.
  | "stale_fence"
  // the posted input hash is not the committed one: Store.postEffect, resolveUncertain and their checks.
  | "input_hash_mismatch"
  // an uncertain effect needs explicit recovery: Store.postEffect, bindSession, unbindSession; Engine.resume.
  | "effect_uncertain"
  // recovery named an effect that is not uncertain: Store.resolveUncertain and its check; Engine.resolveUncertain.
  | "effect_not_uncertain"
  // a settled effect got a different result: Store.postEffect and its check.
  | "effect_conflict"
  // another engine holds the run's live lease: Store.claimRun, bindSession, unbindSession, repair; every Engine operation.
  | "run_leased"
  // the run already finished: Store.requestEffect, bindSession.
  | "run_terminal"
  // the session already has an active run: Store.createRun, bindSession without force.
  | "session_occupied"
  // the run status table forbids the move: every Store write that transitions a run.
  | "illegal_transition"
  // a hook threw or timed out: HookRegistry.dispatch and dispatchOne. The engine blocks the run instead of failing it.
  | "hook_failed";

type ErrorCategory = Extract<
  OmnipotenceErrorCode,
  "usage_error" | "validation_error" | "state_conflict" | "operational_error"
>;

/**
 * The CLI error code each code reports under. An error that is not an `OmnipotenceError` reports as
 * `validation_error` when it is a `TypeError` and as `operational_error` otherwise.
 */
export const errorCategory: Readonly<Record<OmnipotenceErrorCode, ErrorCategory>> = {
  usage_error: "usage_error",
  validation_error: "validation_error",
  state_conflict: "state_conflict",
  operational_error: "operational_error",
  stale_fence: "state_conflict",
  input_hash_mismatch: "validation_error",
  effect_uncertain: "state_conflict",
  effect_not_uncertain: "state_conflict",
  effect_conflict: "state_conflict",
  run_leased: "state_conflict",
  run_terminal: "state_conflict",
  session_occupied: "state_conflict",
  illegal_transition: "state_conflict",
  hook_failed: "operational_error",
};

export class OmnipotenceError extends Error {
  readonly code: OmnipotenceErrorCode;
  /** the run the condition is about, when one is: a lease conflict names the run whose lease is held. */
  readonly runId: string | null;
  /** the hook and phase of a `hook_failed` error. */
  readonly hookId: string | null;
  readonly phase: HookPhase | null;

  constructor(
    code: OmnipotenceErrorCode,
    message: string,
    options: { runId?: string; hookId?: string; phase?: HookPhase } = {},
  ) {
    super(message);
    this.name = "OmnipotenceError";
    this.code = code;
    this.runId = options.runId ?? null;
    this.hookId = options.hookId ?? null;
    this.phase = options.phase ?? null;
  }
}

export function errorMessage(error: unknown): string {
  // a disposal failure during another failure carries both, and its own message is empty.
  if (error instanceof SuppressedError) {
    return `${errorMessage(error.error)} (while handling: ${errorMessage(error.suppressed)})`;
  }
  if (error instanceof AggregateError && error.errors.length > 0) {
    const members = error.errors.map(errorMessage).join("; ");
    return error.message ? `${error.message}: ${members}` : members;
  }
  return error instanceof Error ? error.message : String(error);
}

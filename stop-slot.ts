export type StopDecision =
  | { decision: "block"; reason: string }
  | { continue: true; additionalContext?: string }
  | undefined;

export type StopEvent = { timestamp?: number; stop_hook_active?: boolean };
export type StopContext = { cwd: string; sessionId: string };
export type StopFn = (
  event: StopEvent,
  context: StopContext,
) => Promise<StopDecision> | StopDecision;

export interface stopslot {
  install: (sessionId: string, fn: StopFn) => () => void;
  decide: (event: StopEvent, context: StopContext) => Promise<StopDecision>;
}

/** the extensions that answer a session stop after the gates, in the order they are asked. */
export const STOP_OWNERS = ["questionnaire", "omnipotence"] as const;
export type StopOwner = (typeof STOP_OWNERS)[number];

/**
 * @cc [label:ceiling] global-stop-slot-registry
 * the omp loader imports each extension's relative modules under a per-load `?mtime=` tag, so every
 * extension that imports this file runs its own copy of it. the registry lives on globalThis under one
 * Symbol.for key, so all copies in a process read and write the same slots.
 * until: the omp loader shares one module instance across extensions; then a module-local map.
 */
const slotsKey = Symbol.for("nikos-agent-stack.stop-slots");
const shared = globalThis as typeof globalThis & {
  [slotsKey]?: Map<string, Map<string, StopFn>>;
};
const slots = (shared[slotsKey] ??= new Map<string, Map<string, StopFn>>());

/**
 * @cc [label:architecture] shared-session-stop-slots
 * Same-process module copies share registrations by owner and session id.
 * Callers own session lifetimes and release their registration on shutdown.
 * Releasing a replaced registration cannot remove its successor.
 */
export function createstopslot(owner: string): stopslot {
  const installed = slots.get(owner) ?? new Map<string, StopFn>();
  slots.set(owner, installed);
  return {
    install(sessionId, fn) {
      installed.set(sessionId, fn);
      return () => {
        if (installed.get(sessionId) === fn) installed.delete(sessionId);
      };
    },
    async decide(event, context) {
      return installed.get(context.sessionId)?.(event, context);
    },
  };
}

/** install one owner's stop decision for a session; the returned function releases only this registration. */
export function installStop(owner: StopOwner, sessionId: string, fn: StopFn): () => void {
  return createstopslot(owner).install(sessionId, fn);
}

/**
 * @cc [label:product] session-stop-order
 * The first owner in `STOP_OWNERS` with a decision for the session wins. A failing owner is reported
 * through `onError` and skipped, so one broken extension never decides or hides another's stop.
 */
export async function decideStop(
  event: StopEvent,
  context: StopContext,
  onError: (owner: StopOwner, error: unknown) => void,
): Promise<StopDecision> {
  for (const owner of STOP_OWNERS) {
    try {
      const decision = await createstopslot(owner).decide(event, context);
      if (decision !== undefined) return decision;
    } catch (error) {
      onError(owner, error);
    }
  }
  return undefined;
}

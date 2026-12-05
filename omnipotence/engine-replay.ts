// How the engine replays `process.run`: the process registry and the identities replay checks, the signals
// a context call raises instead of a value, the plan-mode context, and a context's lifetime.
import { createHash } from "node:crypto";
import { childRunPrefix } from "./contract.ts";
import type {
  AdvanceResult,
  EffectKind,
  EffectRecord,
  JsonValue,
  Modes,
  ProcessBlueprint,
  ProcessContext,
  ProcessDefinition,
  ProcessParent,
  RunRecord,
} from "./contract.ts";
import {
  assertProcessId,
  compareVersions,
  jsonValueOf,
  objectRecord,
  stableJson,
} from "./schema.ts";

export class EffectPending extends Error {
  readonly effects: EffectRecord[];

  constructor(effects: EffectRecord[]) {
    super("effects pending");
    this.effects = effects;
  }
}

type PlanEntry = {
  key: string;
  kind: EffectKind;
  input: JsonValue;
};

export type ContextTracker = <Result>(operation: () => Promise<Result>) => Promise<Result>;

export class PlanPending extends Error {
  readonly requests: PlanEntry[];

  constructor(requests: PlanEntry[]) {
    super("plan effects pending");
    this.requests = requests;
  }
}

export class ProcessHalt extends Error {
  readonly payload: JsonValue;

  constructor(reason: string, payload: JsonValue) {
    super(reason);
    this.payload = payload;
  }
}

export class ProcessBlocked extends Error {}

// installed process code tells an effect failure from a pending effect by this error's name.
export class EffectExecutionError extends Error {
  readonly effect: EffectRecord;

  constructor(effect: EffectRecord) {
    const detail = effect.error === null ? "effect failed" : stableJson(effect.error);
    super(`effect ${effect.key} failed: ${detail}`);
    this.name = "effectexecutionerror";
    this.effect = effect;
  }
}

export function subprocessRunId(
  parentRunId: string,
  key: string,
  processId: string,
  version: string,
  input: JsonValue,
): string {
  const digest = createHash("sha256")
    .update(`${parentRunId}\n${key}\n${processId}\n${version}\n${stableJson(input)}`)
    .digest("hex");
  return `${childRunPrefix}${digest.slice(0, 32)}`;
}

export function processHash(process: Readonly<ProcessDefinition>): string {
  const source = Function.prototype.toString.call(process.run);
  return createHash("sha256")
    .update(
      `${process.id}\n${process.version}\n${process.sourcehash ?? ""}\n${stableJson(process.input)}\n${stableJson(process.output)}\n${source}`,
    )
    .digest("hex");
}

export function runBlueprint(run: {
  blueprintname?: string | null;
  blueprintversion?: string | null;
}): ProcessBlueprint | null {
  if (!run.blueprintname || !run.blueprintversion) return null;
  return { name: run.blueprintname, version: run.blueprintversion };
}

export function assertParallelMaxConcurrency(maxConcurrency: number): void {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) {
    throw new TypeError("parallel.maxconcurrency: expected integer from 1 to 64");
  }
}

export function isTurnBudgetReason(reason: string | null | undefined): boolean {
  if (reason === null || reason === undefined) return false;
  return reason.startsWith("turn budget ");
}

// modes without optional breakpoints approve every breakpoint the process did not mark required.
export function autoApproval(run: RunRecord, input: JsonValue, modes: Modes): JsonValue | null {
  if (modes.policy(run.mode).optionalbreakpoints) return null;
  if (objectRecord(input, "breakpoint input").required === true) return null;
  return { approved: true, mode: run.mode };
}

export function terminalResult(run: RunRecord): AdvanceResult | null {
  if (run.status === "completed") return { status: "completed", run, output: run.output ?? null };
  if (run.status === "failed")
    return { status: "failed", run, error: run.blockedreason ?? "process failed" };
  if (run.status === "halted")
    return { status: "halted", run, reason: run.blockedreason ?? "process halted" };
  if (run.status === "blocked")
    return { status: "blocked", run, reason: run.blockedreason ?? "run blocked" };
  return null;
}

export function effectValue(effect: EffectRecord): JsonValue {
  if (effect.status === "resolved_ok") return effect.value;
  if (effect.status === "resolved_error" || effect.status === "cancelled") {
    throw new EffectExecutionError(effect);
  }
  if (effect.status === "uncertain")
    throw new ProcessBlocked(`effect ${effect.key} outcome is uncertain`);
  throw new EffectPending([effect]);
}

export class ProcessRegistry {
  private readonly processes = new Map<string, Readonly<ProcessDefinition>>();

  register(process: Readonly<ProcessDefinition>): void {
    const key = `${process.id}@${process.version}@${process.blueprint?.name ?? ""}@${process.blueprint?.version ?? ""}`;
    if (this.processes.has(key)) throw new Error(`process ${key} is already registered`);
    this.processes.set(key, process);
  }

  list(): Readonly<ProcessDefinition>[] {
    return [...this.processes.values()].sort((left, right) => {
      const leftBlueprintVersion = left.blueprint?.version;
      const rightBlueprintVersion = right.blueprint?.version;
      return (
        left.id.localeCompare(right.id) ||
        compareVersions(left.version, right.version) ||
        (leftBlueprintVersion === undefined
          ? rightBlueprintVersion === undefined
            ? 0
            : -1
          : rightBlueprintVersion === undefined
            ? 1
            : compareVersions(leftBlueprintVersion, rightBlueprintVersion))
      );
    });
  }

  resolve(
    processId: string,
    version?: string,
    blueprint?: ProcessBlueprint | null,
  ): Readonly<ProcessDefinition> {
    const selected = this.find(processId, version, blueprint);
    if (!selected)
      throw new Error(`process ${processId}${version ? `@${version}` : ""} is not registered`);
    return selected;
  }

  find(
    processId: string,
    version?: string,
    blueprint?: ProcessBlueprint | null,
  ): Readonly<ProcessDefinition> | undefined {
    assertProcessId(processId);
    const candidates = [...this.processes.values()]
      .filter((process) => process.id === processId)
      .filter((process) => version === undefined || process.version === version)
      .filter((process) =>
        blueprint
          ? process.blueprint?.name === blueprint.name &&
            process.blueprint.version === blueprint.version
          : process.active,
      )
      .sort((left, right) => compareVersions(right.version, left.version));
    const selected = candidates[0];
    if (!selected) return undefined;
    if (
      !blueprint &&
      candidates.length > 1 &&
      compareVersions(selected.version, candidates[1].version) === 0
    ) {
      throw new Error(`process ${processId}@${selected.version} is ambiguous across blueprints`);
    }
    return selected;
  }
}

/** The context plan mode runs a process against: the first effect it would wait on ends the run as its plan. */
export function planContext(
  run: RunRecord,
  parent: ProcessParent | null,
  track: ContextTracker,
  modes: Modes,
): ProcessContext {
  const pending = (request: PlanEntry): Promise<never> =>
    Promise.reject(new PlanPending([request]));
  return {
    runid: run.id,
    parent,
    profile: run.profile,
    task: (key, input) => track(() => pending({ key, kind: "task", input })),
    parallel: (key, requests, maxConcurrency) =>
      track(() => {
        const effectiveConcurrency = maxConcurrency ?? Math.max(1, requests.length);
        assertParallelMaxConcurrency(effectiveConcurrency);
        if (requests.length === 0) return Promise.resolve([]);
        return pending({
          key,
          kind: "parallel",
          input: {
            maxconcurrency: effectiveConcurrency,
            requests: requests.map((request) => ({
              key: request.key,
              kind: request.kind,
              input: request.input,
            })),
          },
        });
      }),
    subprocess: (key, processId, input) =>
      track(() => pending({ key, kind: "subprocess", input: { processid: processId, input } })),
    sleep: (key, until) => track(() => pending({ key, kind: "sleep", input: { until } })),
    breakpoint: (key, input) =>
      track(() => {
        const approval = autoApproval(run, input, modes);
        return approval ? Promise.resolve(approval) : pending({ key, kind: "breakpoint", input });
      }),
    hook: (key, hookId, input) =>
      track(() => pending({ key, kind: "hook", input: { hookid: hookId, input } })),
    halt(reason, payload = null): never {
      throw new ProcessHalt(reason, jsonValueOf(payload, "halt payload"));
    },
  };
}

/**
 * Runs `process.run` once against the context `contextFor` builds, under the lifetime `ProcessContext`
 * states in contract.ts: the pending-effect signals here are EffectPending and PlanPending.
 */
export async function runProcess(
  process: Readonly<ProcessDefinition>,
  run: RunRecord,
  contextFor: (track: ContextTracker) => ProcessContext,
): Promise<unknown> {
  let active = true;
  const pending = new Set<Promise<unknown>>();
  const track: ContextTracker = <Result>(operation: () => Promise<Result>): Promise<Result> => {
    let promise: Promise<Result>;
    try {
      if (!active) throw new Error(`run ${run.id} process context has ended`);
      promise = operation();
    } catch (error) {
      promise = Promise.reject(error);
    }
    if (active) pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  };
  const context = contextFor(track);
  let output: unknown;
  let failed = false;
  let failure: unknown;
  try {
    output = await process.run(context, run.input);
  } catch (error) {
    failed = true;
    failure = error;
  }
  active = false;
  const hasPrimary =
    failed && !(failure instanceof EffectPending || failure instanceof PlanPending);
  let errors: unknown[] | undefined;
  for (const result of await Promise.allSettled(pending)) {
    if (result.status !== "rejected") continue;
    const reason: unknown = result.reason;
    if (reason instanceof EffectPending || reason instanceof PlanPending) continue;
    if (hasPrimary && Object.is(reason, failure)) continue;
    errors ??= hasPrimary ? [failure] : [];
    errors.push(reason);
  }
  if (errors)
    throw new AggregateError(
      errors,
      `run ${run.id} context calls failed after the process settled`,
    );
  if (failed) throw failure;
  return output;
}

import { hookPhases } from "./contract.ts";
import type {
  CreateHookRegistry,
  HookDefinition,
  HookPhase,
  HookRegistry,
  HookResult,
  HookSelector,
  JsonValue,
  ProcessBlueprint,
} from "./contract.ts";
import { errorMessage, OmnipotenceError } from "./errors.ts";
import { compareVersions, jsonValueOf } from "./schema.ts";

class HookTimeout extends Error {}

function compareHooks(left: Readonly<HookDefinition>, right: Readonly<HookDefinition>): number {
  return left.priority - right.priority || left.id.localeCompare(right.id);
}

async function executeHook(
  hook: Readonly<HookDefinition>,
  payload: JsonValue,
): Promise<HookResult> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timeout = setTimeout(() => {
    // A hook that rejects in response to abort must still report a timeout.
    deadline.reject(new HookTimeout());
    controller.abort();
  }, hook.timeoutms);
  const started = performance.now();
  try {
    const output = await Promise.race([hook.run(payload, controller.signal), deadline.promise]);
    return {
      hookid: hook.id,
      version: hook.version,
      phase: hook.phase,
      output: jsonValueOf(output, "hook output"),
      durationms: performance.now() - started,
    };
  } catch (error) {
    const message =
      error instanceof HookTimeout
        ? `hook ${hook.id} timed out after ${hook.timeoutms}ms during ${hook.phase}`
        : `hook ${hook.id} failed during ${hook.phase}: ${errorMessage(error)}`;
    throw new OmnipotenceError("hook_failed", message, { hookId: hook.id, phase: hook.phase });
  } finally {
    clearTimeout(timeout);
  }
}

class Registry implements HookRegistry {
  private readonly hooks = new Map<string, Readonly<HookDefinition>>();

  register(hook: Readonly<HookDefinition>): void {
    const key = `${hook.id}@${hook.version}@${hook.blueprint?.name ?? ""}@${hook.blueprint?.version ?? ""}`;
    if (this.hooks.has(key)) throw new Error(`hook ${hook.id} is already registered`);
    this.hooks.set(key, hook);
  }

  list(phase?: HookPhase): Readonly<HookDefinition>[] {
    const selected: Readonly<HookDefinition>[] = [];
    for (const hook of this.hooks.values()) {
      if (hook.active && (phase === undefined || hook.phase === phase)) selected.push(hook);
    }
    return selected.sort(compareHooks);
  }

  resolve(hookId: string, selector?: HookSelector): Readonly<HookDefinition> {
    const version = selector?.version;
    const blueprintName = selector?.blueprintname;
    const blueprintVersion = selector?.blueprintversion;
    const candidates: Readonly<HookDefinition>[] = [];
    for (const hook of this.hooks.values()) {
      if (hook.id !== hookId || (version !== undefined && hook.version !== version)) continue;
      if (blueprintName === undefined) {
        if (!hook.active) continue;
      } else if (blueprintName === null) {
        if (hook.blueprint || (blueprintVersion !== undefined && blueprintVersion !== null))
          continue;
      } else if (
        hook.blueprint?.name !== blueprintName ||
        hook.blueprint.version !== blueprintVersion
      ) {
        continue;
      }
      candidates.push(hook);
    }
    candidates.sort((left, right) => compareVersions(right.version, left.version));
    const [hook, next] = candidates;
    if (!hook) throw new Error(`hook ${hookId} is not registered`);
    if (blueprintName === undefined && next && compareVersions(hook.version, next.version) === 0) {
      throw new Error(`hook ${hookId}@${hook.version} is ambiguous across blueprints`);
    }
    return hook;
  }

  listFor(phase: HookPhase, blueprint?: ProcessBlueprint | null): Readonly<HookDefinition>[] {
    const selected: Readonly<HookDefinition>[] = [];
    for (const hook of this.hooks.values()) {
      if (hook.phase !== phase) continue;
      if (blueprint === undefined || !hook.blueprint) {
        if (hook.active) selected.push(hook);
      } else if (
        blueprint !== null &&
        hook.blueprint.name === blueprint.name &&
        hook.blueprint.version === blueprint.version
      ) {
        selected.push(hook);
      }
    }
    return selected.sort(compareHooks);
  }

  async dispatch(
    phase: HookPhase,
    input: JsonValue,
    blueprint?: ProcessBlueprint | null,
  ): Promise<HookResult[]> {
    if (!hookPhases.includes(phase)) throw new TypeError(`hook.phase: unsupported phase ${phase}`);
    const hooks = this.listFor(phase, blueprint);
    const payload = jsonValueOf(input, "hook input");
    const results: HookResult[] = [];
    for (const hook of hooks) results.push(await executeHook(hook, payload));
    return results;
  }

  async dispatchOne(
    hookId: string,
    input: JsonValue,
    selector?: HookSelector,
  ): Promise<HookResult> {
    const hook = this.resolve(hookId, selector);
    return executeHook(hook, jsonValueOf(input, "hook input"));
  }
}

export const createHookRegistry: CreateHookRegistry = () => new Registry();

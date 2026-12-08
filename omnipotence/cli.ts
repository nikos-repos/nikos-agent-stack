// The `omnipotence` operator CLI, built from injected modules. The composition root resolves the
// settings, passes argv and exits with the code `runOmnipotenceCli` resolves to.
import { existsSync } from "node:fs";
import { orchestrationModes } from "./contract.ts";
import type {
  AdvanceResult,
  Blueprints,
  EffectPost,
  EffectRecord,
  Engine,
  HookDefinition,
  HookRegistry,
  JsonValue,
  OrchestrationMode,
  Profiles,
  RunOmnipotenceCli,
  Store,
  UncertainResolution,
} from "./contract.ts";
import { OmnipotenceError, errorCategory, errorMessage } from "./errors.ts";
import { emptyProfile, jsonValueOf, parseJson } from "./schema.ts";

const usage = `omnipotence commands:
  run start|status|events|resume|halt|list
  effect list|show|post|resolve-uncertain
  session status|bind|unbind
  process list|show|validate|plan
  profile show|write|merge|render
  blueprint list|inspect|install|update|rollback|remove
  hook list|inspect|probe
  doctor
  repair

global flags: --json --dry-run --help --version`;

const commandFlags: Record<string, readonly string[]> = {
  "run start": ["--mode", "--input", "--profile", "--process-version", "--session"],
  "run resume": ["--input"],
  "run halt": ["--reason"],
  "effect post": ["--root", "--fence", "--input-hash", "--status", "--value", "--error"],
  "effect resolve-uncertain": [
    "--root",
    "--fence",
    "--input-hash",
    "--decision",
    "--value",
    "--error",
  ],
  "session bind": ["--force"],
  "process plan": ["--input"],
  "profile show": ["--root"],
  "profile write": ["--root", "--input"],
  "profile merge": ["--root", "--input"],
  "profile render": ["--root"],
  "hook probe": ["--input"],
};

/** The exit code of each `--json` error code. */
const exitCodes = {
  usage_error: 2,
  validation_error: 2,
  state_conflict: 3,
  operational_error: 1,
} as const;

/** What every command handler reads: the remaining argv, the opened store and its modules. */
interface Cli {
  readonly args: string[];
  readonly action: string | undefined;
  readonly dryRun: boolean;
  readonly cwd: string;
  readonly dbPath: string;
  readonly store: Store;
  readonly hooks: HookRegistry;
  readonly engine: Engine;
  readonly profiles: Profiles;
  readonly blueprints: Blueprints;
  readonly emit: (data: JsonValue) => void;
}

function usageError(message: string): OmnipotenceError {
  return new OmnipotenceError("usage_error", message);
}

function assertKnownFlags(args: readonly string[], command: string): void {
  const allowed = commandFlags[command] ?? [];
  for (const value of args) {
    if (value.startsWith("--") && !allowed.includes(value)) {
      throw usageError(`unknown flag ${value} for ${command}`);
    }
  }
}

function pullFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw usageError(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

function pullBoolean(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function parseHash(value: string | undefined, label: string): string {
  if (value === undefined || !/^[a-f0-9]{64}$/.test(value)) {
    throw usageError(`${label} requires a sha256 value`);
  }
  return value;
}

function required(args: string[], index: number, label: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) throw usageError(`${label} is required`);
  return value;
}

function jsonArgument(args: string[], name: string, fallback: JsonValue): JsonValue {
  const value = pullFlag(args, name);
  return value === undefined ? fallback : parseJson(value, name);
}

function parseInteger(value: string | undefined, label: string): number {
  if (value === undefined || !/^\d+$/.test(value)) throw usageError(`${label} requires an integer`);
  return Number(value);
}

function parseMode(value: string | undefined): OrchestrationMode {
  const requested = value ?? "babysit";
  const mode = orchestrationModes.find((entry) => entry === requested);
  if (!mode) throw usageError(`unsupported run mode ${requested}`);
  return mode;
}

function resultValue(result: AdvanceResult): JsonValue {
  return jsonValueOf(result, "cli result");
}

function resultCode(result: AdvanceResult): number {
  return result.status === "blocked" ? 3 : 0;
}

function existingEffect(store: Store, runId: string, effectId: string): EffectRecord {
  const effect = store.getEffect(runId, effectId);
  if (!effect) throw new Error(`effect ${effectId} does not exist`);
  return effect;
}

// the CLI's own checks run before the store's, so their wording stays: a stale fence names the
// posted fence first.
function assertPostable(target: EffectRecord, fence: number, inputHash: string): void {
  if (target.fence !== fence) {
    const message = `stale effect fence ${fence}; current fence is ${target.fence}`;
    throw new OmnipotenceError("stale_fence", message, { runId: target.runid });
  }
  if (target.inputhash !== inputHash) {
    const message = `effect ${target.id} input hash mismatch`;
    throw new OmnipotenceError("input_hash_mismatch", message, { runId: target.runid });
  }
}

function hookSummary(hook: Readonly<HookDefinition>): JsonValue {
  return {
    id: hook.id,
    version: hook.version,
    phase: hook.phase,
    priority: hook.priority,
    timeoutms: hook.timeoutms,
  };
}

export const runOmnipotenceCli: RunOmnipotenceCli = async (argv, modules) => {
  const args = [...argv];
  const json = pullBoolean(args, "--json");
  const dryRun = pullBoolean(args, "--dry-run");
  const stdout = (text: string) => process.stdout.write(text);
  const stderr = (text: string) => process.stderr.write(text);
  const cwd = process.cwd();
  const { settings } = modules;
  const dbPath = settings.databasePath;

  if (pullBoolean(args, "--help") || args.length === 0) {
    stdout(`${usage}\n`);
    return 0;
  }
  if (pullBoolean(args, "--version")) {
    stdout("1.0.0\n");
    return 0;
  }

  let store: Store | undefined;
  const emit = (data: JsonValue): void => {
    stdout(`${json ? JSON.stringify({ ok: true, data }) : JSON.stringify(data, null, 2)}\n`);
  };
  try {
    const group = required(args, 0, "command");
    const action = args[1];
    const command = action ? `${group} ${action}` : group;
    assertKnownFlags(args, command);
    if (group === "doctor" && !existsSync(dbPath)) {
      emit({ ok: false, issues: [`database ${dbPath} does not exist`] });
      return 3;
    }
    const readonly = dryRun || group === "doctor";
    const statePath = readonly && !existsSync(dbPath) ? ":memory:" : dbPath;
    store = modules.createStore({
      path: statePath,
      readonly: readonly && statePath !== ":memory:",
    });
    const hooks = modules.createHookRegistry();
    const engine = modules.createEngine({ store, hooks, modes: modules.modes });
    const profiles = modules.createProfiles({ store });
    const blueprints = modules.createBlueprints({
      store,
      installRoot: settings.blueprintRoot,
      engineVersion: settings.engineVersion,
    });
    const needsEngine =
      group === "process" ||
      group === "hook" ||
      (group === "run" && (action === "start" || action === "resume")) ||
      (group === "effect" && (action === "post" || action === "resolve-uncertain"));
    if (needsEngine) {
      const loaded = await blueprints.loadActive();
      for (const definition of loaded.processes) engine.register(definition);
      for (const hook of loaded.hooks) hooks.register(hook);
    }
    const cli: Cli = {
      args,
      action,
      dryRun,
      cwd,
      dbPath,
      store,
      hooks,
      engine,
      profiles,
      blueprints,
      emit,
    };
    return await dispatch(cli, group);
  } catch (error) {
    const code =
      error instanceof OmnipotenceError
        ? errorCategory[error.code]
        : error instanceof TypeError
          ? "validation_error"
          : "operational_error";
    const message = errorMessage(error);
    if (json) {
      stdout(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
    } else {
      stderr(`${message}\n`);
    }
    return exitCodes[code];
  } finally {
    store?.close();
  }
};

async function dispatch(cli: Cli, group: string): Promise<number> {
  if (group === "doctor") {
    const stateReport = cli.store.doctor();
    const blueprintReport = cli.blueprints.doctor();
    const report = {
      ok: stateReport.ok && blueprintReport.ok,
      issues: [...stateReport.issues, ...blueprintReport.issues],
    };
    cli.emit(jsonValueOf(report));
    return report.ok ? 0 : 3;
  }
  if (group === "repair") {
    if (cli.dryRun) {
      cli.emit({ action: "repair", dbpath: cli.dbPath });
      return 0;
    }
    cli.emit(jsonValueOf(cli.store.repair()));
    return 0;
  }
  if (group === "run") return runCommand(cli);
  if (group === "effect") return effectCommand(cli);
  if (group === "session") return sessionCommand(cli);
  if (group === "process") return processCommand(cli);
  if (group === "profile") return profileCommand(cli);
  if (group === "blueprint") return blueprintCommand(cli);
  if (group === "hook") return hookCommand(cli);
  throw usageError(`unknown command ${group}`);
}

async function runCommand(cli: Cli): Promise<number> {
  const { args, action, store, engine } = cli;
  if (action === "start") {
    const processId = required(args, 2, "process id");
    const mode = parseMode(pullFlag(args, "--mode"));
    const input = jsonArgument(args, "--input", {});
    const profilePatch = jsonArgument(args, "--profile", emptyProfile());
    const processVersion = pullFlag(args, "--process-version");
    const sessionId = pullFlag(args, "--session") ?? null;
    const start = engine.prepare(
      {
        processid: processId,
        processversion: processVersion,
        sessionid: sessionId,
        mode,
        input,
        cwd: cli.cwd,
        profilepatch: profilePatch,
      },
      // an explicit `--profile null` patches nothing, like an omitted one.
      (defaults) => cli.profiles.snapshot(cli.cwd, defaults, profilePatch ?? emptyProfile()),
    );
    if (cli.dryRun) {
      cli.emit({
        action: "start",
        processid: processId,
        processversion: start.processversion ?? null,
        mode,
        input,
        profile: start.profile ?? null,
        sessionid: sessionId,
      });
      return 0;
    }
    const started = await engine.start(start);
    cli.emit(resultValue(started));
    return resultCode(started);
  }
  if (action === "status") {
    const runId = required(args, 2, "run id");
    const run = store.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    cli.emit(jsonValueOf(run));
    return 0;
  }
  if (action === "events") {
    cli.emit({ events: jsonValueOf(store.events(required(args, 2, "run id"))) });
    return 0;
  }
  if (action === "list") {
    cli.emit({ runs: jsonValueOf(store.listRuns()) });
    return 0;
  }
  if (action === "resume") {
    const runId = required(args, 2, "run id");
    const run = store.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    const response = pullFlag(args, "--input");
    if (cli.dryRun) {
      cli.emit({
        action: "resume",
        runid: runId,
        response: response === undefined ? null : parseJson(response, "--input"),
      });
      return 0;
    }
    const resumed = await engine.resume(
      runId,
      response === undefined ? undefined : parseJson(response, "--input"),
    );
    cli.emit(resultValue(resumed));
    return resultCode(resumed);
  }
  if (action === "halt") {
    const runId = required(args, 2, "run id");
    const run = store.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    const reason = pullFlag(args, "--reason") ?? "halted by user";
    if (cli.dryRun) {
      cli.emit({ action: "halt", runid: runId, reason });
      return 0;
    }
    const halted = await engine.halt(runId, reason);
    cli.emit(jsonValueOf(halted.run));
    return 0;
  }
  throw usageError("run command must be start, status, events, resume, halt, or list");
}

async function effectCommand(cli: Cli): Promise<number> {
  const { args, action, store } = cli;
  if (action === "list") {
    cli.emit({ effects: jsonValueOf(store.listEffects(required(args, 2, "run id"))) });
    return 0;
  }
  if (action === "show") {
    const runId = required(args, 2, "run id");
    const effectId = required(args, 3, "effect id");
    cli.emit(jsonValueOf(existingEffect(store, runId, effectId)));
    return 0;
  }
  if (action === "post") return effectPost(cli);
  if (action === "resolve-uncertain") return effectResolve(cli);
  throw usageError("effect command must be list, show, post, or resolve-uncertain");
}

async function effectPost(cli: Cli): Promise<number> {
  const { args } = cli;
  const runId = required(args, 2, "run id");
  const effectId = required(args, 3, "effect id");
  const rootRunId = pullFlag(args, "--root") ?? runId;
  const fence = parseInteger(pullFlag(args, "--fence"), "--fence");
  const inputHash = parseHash(pullFlag(args, "--input-hash"), "--input-hash");
  const status = pullFlag(args, "--status");
  if (status !== "ok" && status !== "error" && status !== "uncertain" && status !== "cancelled") {
    throw usageError("--status must be ok, error, uncertain, or cancelled");
  }
  const value = jsonArgument(args, "--value", null);
  assertPostable(existingEffect(cli.store, runId, effectId), fence, inputHash);
  const error = jsonArgument(args, "--error", null);
  const post = {
    runid: runId,
    effectid: effectId,
    fence,
    inputhash: inputHash,
    status,
    value,
    error,
  } satisfies EffectPost;
  if (cli.dryRun) {
    cli.store.checkEffectPost(post);
    cli.emit({ action: "effect_post", rootrunid: rootRunId, ...post });
    return 0;
  }
  const posted = await cli.engine.postEffect({ rootrunid: rootRunId, ...post });
  cli.emit(resultValue(posted));
  return resultCode(posted);
}

async function effectResolve(cli: Cli): Promise<number> {
  const { args } = cli;
  const runId = required(args, 2, "run id");
  const effectId = required(args, 3, "effect id");
  const rootRunId = pullFlag(args, "--root") ?? runId;
  const fence = parseInteger(pullFlag(args, "--fence"), "--fence");
  const inputHash = parseHash(pullFlag(args, "--input-hash"), "--input-hash");
  const decision = pullFlag(args, "--decision");
  if (decision !== "confirm" && decision !== "fail" && decision !== "retry") {
    throw usageError("--decision must be confirm, fail, or retry");
  }
  const value = jsonArgument(args, "--value", null);
  const target = existingEffect(cli.store, runId, effectId);
  if (target.status !== "uncertain") {
    const message = `effect ${effectId} is not uncertain`;
    throw new OmnipotenceError("effect_not_uncertain", message, { runId: target.runid });
  }
  assertPostable(target, fence, inputHash);
  const error = jsonArgument(args, "--error", null);
  const resolution = {
    runid: runId,
    effectid: effectId,
    fence,
    inputhash: inputHash,
    decision,
    value,
    error,
  } satisfies UncertainResolution;
  if (cli.dryRun) {
    cli.store.checkUncertainResolution(resolution);
    cli.emit({ action: "resolve_uncertain", rootrunid: rootRunId, ...resolution });
    return 0;
  }
  const resolved = await cli.engine.resolveUncertain({ rootrunid: rootRunId, ...resolution });
  cli.emit(resultValue(resolved));
  return resultCode(resolved);
}

function sessionCommand(cli: Cli): number {
  const { args, action, store } = cli;
  const sessionId = required(args, 2, "session id");
  if (action === "status") {
    const run = store.getSessionRun(sessionId);
    cli.emit({ sessionid: sessionId, run: run ? jsonValueOf(run) : null });
    return 0;
  }
  if (action === "bind") {
    const runId = required(args, 3, "run id");
    const force = pullBoolean(args, "--force");
    if (cli.dryRun) {
      cli.emit({ action: "session_bind", sessionid: sessionId, runid: runId, force });
      return 0;
    }
    cli.emit(jsonValueOf(store.bindSession(sessionId, runId, force)));
    return 0;
  }
  if (action === "unbind") {
    if (cli.dryRun) {
      cli.emit({ action: "session_unbind", sessionid: sessionId });
      return 0;
    }
    cli.emit({ run: jsonValueOf(store.unbindSession(sessionId)) });
    return 0;
  }
  throw usageError("session command must be status, bind, or unbind");
}

async function processCommand(cli: Cli): Promise<number> {
  const { args, action, engine } = cli;
  if (action === "list") {
    cli.emit({
      processes: engine.listProcesses().map((definition) => ({
        id: definition.id,
        version: definition.version,
        blueprint: definition.blueprint
          ? `${definition.blueprint.name}@${definition.blueprint.version}`
          : null,
      })),
    });
    return 0;
  }
  if (action === "show" || action === "validate") {
    const definition = engine.resolveProcess(required(args, 2, "process id"));
    cli.emit({
      id: definition.id,
      version: definition.version,
      maxturns: definition.maxturns,
      input: jsonValueOf(definition.input),
      output: jsonValueOf(definition.output),
    });
    return 0;
  }
  if (action === "plan") {
    const processId = required(args, 2, "process id");
    const input = jsonArgument(args, "--input", {});
    const start = engine.prepare(
      { processid: processId, sessionid: null, mode: "plan", input, cwd: cli.cwd },
      (defaults) => cli.profiles.snapshot(cli.cwd, defaults, emptyProfile()),
    );
    if (cli.dryRun) {
      cli.emit({ action: "process_plan", processid: processId, input });
      return 0;
    }
    const planned = await engine.start(start);
    cli.emit(resultValue(planned));
    return resultCode(planned);
  }
  throw usageError("process command must be list, show, validate, or plan");
}

function profileCommand(cli: Cli): number {
  const { args, action, profiles } = cli;
  const scope = required(args, 2, "profile scope");
  if (scope !== "user" && scope !== "project")
    throw usageError("profile scope must be user or project");
  const root = scope === "user" ? "" : (pullFlag(args, "--root") ?? cli.cwd);
  if (action === "show") {
    const profile = profiles.read(scope, root);
    if (!profile) throw new Error(`${scope} profile does not exist`);
    cli.emit(jsonValueOf(profile));
    return 0;
  }
  if (action === "write" || action === "merge") {
    const input = jsonArgument(args, "--input", {});
    if (cli.dryRun) {
      const document =
        action === "merge" ? profiles.previewMerge(scope, root, input) : profiles.validate(input);
      cli.emit({ action: `profile_${action}`, scope, root, document });
      return 0;
    }
    const written =
      action === "merge" ? profiles.merge(scope, root, input) : profiles.write(scope, root, input);
    cli.emit(jsonValueOf(written));
    return 0;
  }
  if (action === "render") {
    const profile = profiles.read(scope, root);
    if (!profile) throw new Error(`${scope} profile does not exist`);
    cli.emit({ rendered: profiles.render(profile.document) });
    return 0;
  }
  throw usageError("profile command must be show, write, merge, or render");
}

function blueprintCommand(cli: Cli): number {
  const { args, action, blueprints } = cli;
  if (action === "list") {
    cli.emit({ blueprints: jsonValueOf(blueprints.list()) });
    return 0;
  }
  if (action === "install" || action === "update" || action === "inspect") {
    const source = required(args, 2, "blueprint source");
    if (action === "inspect" || cli.dryRun) {
      cli.emit(jsonValueOf(blueprints.install(source, { dryrun: true })));
      return 0;
    }
    cli.emit(jsonValueOf(blueprints.install(source)));
    return 0;
  }
  if (action === "rollback") {
    const name = required(args, 2, "blueprint name");
    if (cli.dryRun) {
      cli.emit({ action: "blueprint_rollback", name });
      return 0;
    }
    cli.emit(jsonValueOf(blueprints.rollback(name)));
    return 0;
  }
  if (action === "remove") {
    const name = required(args, 2, "blueprint name");
    const version = required(args, 3, "blueprint version");
    if (cli.dryRun) {
      cli.emit({ action: "blueprint_remove", name, version });
      return 0;
    }
    blueprints.remove(name, version);
    cli.emit({ removed: `${name}@${version}` });
    return 0;
  }
  throw usageError("blueprint command must be list, inspect, install, update, rollback, or remove");
}

async function hookCommand(cli: Cli): Promise<number> {
  const { args, action, hooks } = cli;
  if (action === "list") {
    cli.emit({ hooks: hooks.list().map(hookSummary) });
    return 0;
  }
  if (action === "inspect") {
    const hookId = required(args, 2, "hook id");
    const hook = hooks.list().find((entry) => entry.id === hookId);
    if (!hook) throw new Error(`hook ${hookId} is not registered`);
    cli.emit(hookSummary(hook));
    return 0;
  }
  if (action === "probe") {
    const hookId = required(args, 2, "hook id");
    const input = jsonArgument(args, "--input", {});
    if (cli.dryRun) {
      cli.emit({ action: "hook_probe", hookid: hookId, input });
      return 0;
    }
    cli.emit(jsonValueOf(await hooks.dispatchOne(hookId, input)));
    return 0;
  }
  throw usageError("hook command must be list, inspect, or probe");
}

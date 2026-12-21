// The one contract every omnipotence module builds against: shared types, one interface per module, and the
// factory each module exports. Object keys keep their legacy lowercase spelling because they are persisted,
// sent to omp, or parsed from CLI output; only names of functions, methods, types and locals are camelCase.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonType = "null" | "boolean" | "number" | "integer" | "string" | "array" | "object";

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  enum?: readonly JsonPrimitive[];
  min?: number;
  max?: number;
  pattern?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalproperties?: boolean;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export const runStatuses = [
  "created",
  "running",
  "waiting_effect",
  "waiting_for_user",
  "blocked",
  "completed",
  "failed",
  "halted",
] as const;
export type RunStatus = (typeof runStatuses)[number];

export const effectStatuses = [
  "requested",
  "resolved_ok",
  "resolved_error",
  "uncertain",
  "cancelled",
] as const;
export type EffectStatus = (typeof effectStatuses)[number];

export const effectKinds = [
  "task",
  "parallel",
  "subprocess",
  "sleep",
  "breakpoint",
  "hook",
] as const;
export type EffectKind = (typeof effectKinds)[number];

export const orchestrationModes = ["babysit", "plan", "yolo", "forever"] as const;
export type OrchestrationMode = (typeof orchestrationModes)[number];

export const hookPhases = [
  "run_start",
  "before_advance",
  "effect_requested",
  "effect_resolved",
  "run_blocked",
  "run_completed",
  "run_failed",
  "run_halted",
  "recovery",
] as const;
export type HookPhase = (typeof hookPhases)[number];

export const profileScopes = ["user", "project"] as const;
export type ProfileScope = (typeof profileScopes)[number];

/** Every subprocess child run id starts with this; the engine mints such ids and the store never returns them as roots. */
export const childRunPrefix = "child-";

// ---- authoring surface ----

export interface EffectRequest {
  key: string;
  kind: EffectKind;
  input: JsonValue;
}

export interface ParallelRequest extends EffectRequest {
  kind: "task";
}

export interface ProcessParent {
  readonly runid: string;
  readonly effectkey: string;
  readonly processid: string;
  readonly processversion: string;
  readonly blueprintname: string | null;
  readonly blueprintversion: string | null;
}

/**
 * @cc [label:product] engine-context-lifetime
 * Context calls are valid only while process.run is unsettled; a later call rejects. Calls still in flight
 * at settlement are drained under the caller's root lease. A rejection other than the engine's own
 * pending-effect signal fails the run, keeping a real process.run error first when errors combine.
 */
export interface ProcessContext {
  readonly runid: string;
  readonly profile: JsonValue;
  readonly parent: ProcessParent | null;
  task(key: string, input: JsonValue): Promise<JsonValue>;
  parallel(
    key: string,
    requests: readonly ParallelRequest[],
    maxConcurrency?: number,
  ): Promise<JsonValue[]>;
  subprocess(key: string, processId: string, input: JsonValue): Promise<JsonValue>;
  sleep(key: string, until: string): Promise<void>;
  breakpoint(key: string, input: JsonValue): Promise<JsonValue>;
  hook(key: string, hookId: string, input: JsonValue): Promise<JsonValue>;
  halt(reason: string, payload?: JsonValue): never;
}

export interface ProcessBlueprint {
  name: string;
  version: string;
}

export interface ProcessDefinition<Input = unknown, Output = unknown> {
  id: string;
  version: string;
  maxturns: number;
  input: JsonSchema;
  output: JsonSchema;
  blueprint?: ProcessBlueprint;
  active: boolean;
  profiledefaults?: JsonValue;
  sourcehash?: string;
  run(context: ProcessContext, input: Input): Promise<Output>;
}

export interface ProcessInput<Input = unknown, Output = unknown> {
  id: string;
  version: string;
  maxturns?: number;
  input: JsonSchema;
  output: JsonSchema;
  blueprint?: ProcessBlueprint;
  active?: boolean;
  profiledefaults?: JsonValue;
  sourcehash?: string;
  run(context: ProcessContext, input: Input): Promise<Output>;
}

export interface HookDefinition {
  id: string;
  version: string;
  phase: HookPhase;
  priority: number;
  timeoutms: number;
  blueprint?: ProcessBlueprint;
  active: boolean;
  run(input: JsonValue, signal: AbortSignal): Promise<unknown>;
}

export interface HookInput {
  id: string;
  version: string;
  phase: HookPhase;
  priority?: number;
  timeoutms: number;
  blueprint?: ProcessBlueprint;
  active?: boolean;
  run(input: JsonValue, signal: AbortSignal): Promise<unknown>;
}

export interface HookResult {
  hookid: string;
  version: string;
  phase: HookPhase;
  output: JsonValue;
  durationms: number;
}

/**
 * `version` absent: the newest version. `blueprintname` absent: any active hook, blueprint or not, and
 * `blueprintversion` is ignored. `blueprintname: null`: only hooks outside every blueprint (with
 * `blueprintversion` absent or null). A blueprint name: only that exact name and `blueprintversion`, so a
 * name without its version matches nothing.
 */
export interface HookSelector {
  version?: string;
  blueprintname?: string | null;
  blueprintversion?: string | null;
}

// ---- persisted records ----

export interface RunRecord {
  id: string;
  sessionid: string | null;
  processid: string;
  processversion: string;
  processhash: string;
  blueprintname: string | null;
  blueprintversion: string | null;
  profile: JsonValue;
  userprofileversion: number | null;
  projectprofileversion: number | null;
  mode: OrchestrationMode;
  status: RunStatus;
  input: JsonValue;
  output: JsonValue | null;
  blockedreason: string | null;
  maxturns: number;
  turns: number;
  fence: number;
  leaseowner: string | null;
  leaseepoch: number;
  leaseexpiresat: number | null;
  createdat: string;
  updatedat: string;
}

export interface EventRecord {
  id: number;
  runid: string;
  seq: number;
  type: string;
  payload: JsonValue;
  previoushash: string | null;
  hash: string;
  createdat: string;
}

export interface EffectRecord {
  id: string;
  runid: string;
  key: string;
  kind: EffectKind;
  input: JsonValue;
  inputhash: string;
  status: EffectStatus;
  fence: number;
  value: JsonValue | null;
  dispatchingat: string | null;
  error: JsonValue | null;
  dispatchedat: string | null;
  createdat: string;
  updatedat: string;
}

export interface CreateRunInput {
  runid?: string;
  /** the run this one takes the session from, detached with its status kept; any other occupant still refuses. */
  detachrunid?: string;
  processid: string;
  processversion: string;
  processhash: string;
  blueprintname?: string | null;
  blueprintversion?: string | null;
  profile?: JsonValue;
  userprofileversion?: number | null;
  projectprofileversion?: number | null;
  sessionid: string | null;
  mode: OrchestrationMode;
  input: JsonValue;
  maxturns: number;
}

export interface EffectPost {
  runid: string;
  effectid: string;
  fence: number;
  inputhash: string;
  status: "ok" | "error" | "uncertain" | "cancelled";
  value?: JsonValue;
  error?: JsonValue;
}

export interface UncertainResolution {
  runid: string;
  effectid: string;
  fence: number;
  inputhash: string;
  decision: "confirm" | "fail" | "retry";
  value?: JsonValue;
  error?: JsonValue;
}

export interface DispatchClaim {
  effect: EffectRecord;
  claimed: boolean;
}

export interface HookDeliveryRecord {
  runid: string;
  rootrunid: string;
  effectid: string;
  phase: "effect_resolved";
  hookid: string;
  hookversion: string;
  blueprintname: string | null;
  blueprintversion: string | null;
  status: EffectStatus;
  input: JsonValue;
  state: "pending" | "completed";
  error: string | null;
}

export type HookDeliveryInput = Omit<HookDeliveryRecord, "state" | "error">;

export interface ProfileRecord {
  scope: ProfileScope;
  projectroot: string;
  version: number;
  document: JsonValue;
  sourcehash: string;
  updatedat: string;
}

export interface BlueprintRecord {
  name: string;
  version: string;
  sourcepath: string;
  installpath: string;
  contenthash: string;
  manifest: JsonValue;
  active: boolean;
  config: JsonValue;
  installedat: string;
}

export interface BlueprintInput {
  name: string;
  version: string;
  sourcepath: string;
  installpath: string;
  contenthash: string;
  manifest: JsonValue;
  active: boolean;
  config: JsonValue;
}

export interface DoctorReport {
  ok: boolean;
  issues: string[];
}

export interface RepairResult {
  backup: string;
  report: DoctorReport;
}

// ---- engine ----

export interface StartInput {
  runid?: string;
  detachrunid?: string;
  processid: string;
  processversion?: string;
  blueprintname?: string;
  blueprintversion?: string;
  sessionid: string | null;
  mode: OrchestrationMode;
  input: JsonValue;
  profile?: JsonValue;
  userprofileversion?: number | null;
  projectprofileversion?: number | null;
}

export interface RunRequest {
  processid: string;
  processversion?: string;
  sessionid: string | null;
  mode: OrchestrationMode;
  input: JsonValue;
  cwd: string;
  profilepatch?: JsonValue;
}

export interface EnginePost extends EffectPost {
  rootrunid: string;
}

export interface EngineResolution extends UncertainResolution {
  rootrunid: string;
}

export type AdvanceResult =
  | { status: "waiting"; run: RunRecord; effects: EffectRecord[] }
  | { status: "completed"; run: RunRecord; output: JsonValue }
  | { status: "blocked"; run: RunRecord; reason: string }
  | { status: "failed"; run: RunRecord; error: string }
  | { status: "halted"; run: RunRecord; reason: string };

export interface EffectCommit {
  status: "committed" | "duplicate" | "blocked";
  run: RunRecord;
  effect: EffectRecord;
  reason?: string;
}

// ---- profiles, blueprints, modes, status line, /factory ----

export type ProfileDocument = Record<string, JsonValue>;

export interface ProfileSnapshot {
  effective: ProfileDocument;
  userprofileversion: number | null;
  projectprofileversion: number | null;
}

export interface BlueprintPlan {
  action: "install";
  name: string;
  version: string;
  sourcepath: string;
  installpath: string;
  contenthash: string;
}

export interface InstallOptions {
  dryrun?: boolean;
}

export interface LoadSummary {
  blueprints: number;
  processes: number;
  hooks: number;
}

export interface LoadedBlueprints {
  processes: Readonly<ProcessDefinition>[];
  hooks: Readonly<HookDefinition>[];
  summary: LoadSummary;
}

export interface ModeConfiguration {
  execute: boolean;
  optionalbreakpoints: boolean;
  persistent: boolean;
}

export interface FactoryFlags {
  preview: boolean;
  fresh: boolean;
  idea: boolean;
  target: string;
}

/** A factory run starts with input `{ projectRoot: projectroot, entry }`; one active factory run per project root. */
export interface FactoryRequest {
  projectroot: string;
  entry: { kind: string; value?: string };
}

// ---- module interfaces ----

/**
 * Durable run state in one SQLite file. Each write commits its rows and their hash-chained events in one
 * transaction. Conditions callers branch on throw `OmnipotenceError` with the code `errors.ts` names.
 */
export interface Store {
  close(): void;

  createRun(input: CreateRunInput): RunRecord;
  listRuns(): RunRecord[];
  getRun(runId: string): RunRecord | null;
  /** The newest nonterminal root run, of any process, whose input object holds the string `value` at `key`. */
  findActiveRunByInput(key: string, value: string): RunRecord | null;
  /** The run and effect that started `childRunId` as a subprocess; null for a root run. */
  parentProcessContext(childRunId: string): ProcessParent | null;
  rootRunId(runId: string): string;
  /**
   * @cc [label:product] omnipotence-scoped-ownership
   * Root and owned runs come from the connected ownership tree only, and only that tree is validated.
   * A requested subprocess may lack a persisted child, even after termination.
   */
  ownedRunIds(runId: string): string[];
  transitionRun(
    runId: string,
    status: RunStatus,
    output?: JsonValue | null,
    reason?: string | null,
  ): RunRecord;
  extendTurnBudget(runId: string, additional: number): RunRecord;
  bumpFence(runId: string): number;
  /** Returns the new lease epoch; `ttlMs` defaults to five minutes. */
  claimRun(runId: string, owner: string, ttlMs?: number): number;
  /** False when `owner` no longer holds lease `epoch`. */
  releaseRun(runId: string, owner: string, epoch: number): boolean;

  getSessionRun(sessionId: string): RunRecord | null;
  /** Rebinding refences the run; `force` halts a run the session already holds instead of refusing. */
  bindSession(sessionId: string, runId: string, force?: boolean): RunRecord;
  unbindSession(sessionId: string): RunRecord | null;

  events(runId: string): EventRecord[];
  recordEvent(runId: string, type: string, payload: JsonValue): EventRecord;

  listEffects(runId: string): EffectRecord[];
  getEffect(runId: string, effectId: string): EffectRecord | null;
  getEffectByKey(runId: string, key: string): EffectRecord | null;
  /** Idempotent per key: a replay with the same kind and input returns the stored effect. */
  requestEffect(runId: string, request: EffectRequest): EffectRecord;
  /**
   * `rootRunId` is the run the caller is advancing. `claimed` is false when another dispatcher already marked the
   * effect, or when that run was blocked after the caller read it.
   */
  claimEffectDispatching(
    runId: string,
    effectId: string,
    fence: number,
    rootRunId: string,
  ): DispatchClaim;
  markEffectDispatched(runId: string, effectId: string, fence: number): EffectRecord;
  revertEffectDispatch(runId: string, effectId: string, fence: number): EffectRecord;
  /** Every check `postEffect` makes, without writing; works on a readonly store. Returns the effect it would post to. */
  checkEffectPost(post: EffectPost): EffectRecord;
  /** Repeating an identical result returns the stored effect unchanged. */
  postEffect(post: EffectPost): EffectRecord;
  /** Every check `resolveUncertain` makes, without writing; works on a readonly store. */
  checkUncertainResolution(resolution: UncertainResolution): EffectRecord;
  resolveUncertain(resolution: UncertainResolution): EffectRecord;

  listHookDeliveries(runId: string, effectId?: string): HookDeliveryRecord[];
  pendingHookDeliveries(runIds: readonly string[]): HookDeliveryRecord[];
  recordHookDelivery(input: HookDeliveryInput): HookDeliveryRecord;
  failHookDelivery(delivery: HookDeliveryRecord, message: string): HookDeliveryRecord;
  completeHookDelivery(delivery: HookDeliveryRecord): HookDeliveryRecord;

  getProfile(scope: ProfileScope, projectRoot: string): ProfileRecord | null;
  /** every stored version of one profile, oldest first. */
  profileHistory(scope: ProfileScope, projectRoot: string): ProfileRecord[];
  /**
   * @cc [label:product] profile-atomic-update
   * An updater observes the latest profile under the write lock. It must be synchronous
   * and must not start another store transaction; a thrown error leaves no version behind.
   */
  writeProfile(
    scope: ProfileScope,
    projectRoot: string,
    document: JsonValue | ((current: ProfileRecord | null) => JsonValue),
  ): ProfileRecord;

  listBlueprints(name?: string): BlueprintRecord[];
  getBlueprint(name: string, version: string): BlueprintRecord | null;
  /**
   * @cc [label:product] blueprint-atomic-config
   * Config migration observes the latest active blueprint under the write lock.
   * The callback must be synchronous and must not start another store transaction.
   */
  writeBlueprint(
    input: BlueprintInput,
    updateConfig?: (active: BlueprintRecord | null) => JsonValue,
  ): BlueprintRecord;
  activateBlueprint(name: string, version: string): BlueprintRecord;
  /**
   * @cc [label:product] blueprint-delete-pin-guard
   * A blueprint pinned by a nonterminal run cannot be deleted; the pin check and
   * registry deletion share the write lock. Returns false when nothing was deleted.
   */
  deleteBlueprint(name: string, version: string, replacementVersion?: string): boolean;

  /**
   * @cc [label:product] omnipotence-doctor-snapshot
   * A report compares events and projections from one read snapshot, including on a readonly connection.
   */
  doctor(): DoctorReport;
  /**
   * @cc [label:product] omnipotence-repair-exclusion
   * Repair refuses live leases and an event log changed since verification; event verification and integrity checks do not hold the write lock.
   */
  repair(): RepairResult;
}

/** Hooks run one at a time, ordered by priority then id; a hook that throws or outlives `timeoutms` fails with `hook_failed`. */
export interface HookRegistry {
  register(hook: Readonly<HookDefinition>): void;
  /** Active hooks, optionally of one phase. */
  list(phase?: HookPhase): Readonly<HookDefinition>[];
  /** The highest matching version; without a selector only active hooks match. */
  resolve(hookId: string, selector?: HookSelector): Readonly<HookDefinition>;
  /** Hooks of `phase` that apply to a run of `blueprint`; null means a run outside every blueprint. */
  listFor(phase: HookPhase, blueprint?: ProcessBlueprint | null): Readonly<HookDefinition>[];
  dispatch(
    phase: HookPhase,
    input: JsonValue,
    blueprint?: ProcessBlueprint | null,
  ): Promise<HookResult[]>;
  dispatchOne(hookId: string, input: JsonValue, selector?: HookSelector): Promise<HookResult>;
}

/**
 * Advances runs by replaying `process.run` against committed effects. Every operation on a run holds its
 * root run's lease for the whole operation and fails with `run_leased` while another engine holds it.
 *
 * @cc [label:product] engine-lease-release-outcome
 * The root lease is released once, after the operation settles; that one release waits out lock
 * conflicts through the store's busy timeout. A failed release is thrown: after a successful operation
 * it replaces the result, and after a failed one both surface as one SuppressedError whose `error` is
 * the release failure and whose `suppressed` is the operation's error.
 * @cc [label:product] engine-post-release-run-snapshot
 * A result's `run` is the stored run read after the root lease is released. It is at least as new as
 * the operation's `status` and may be newer. Callers must check `run` before acting on `status`.
 */
export interface Engine {
  register(process: Readonly<ProcessDefinition>): void;
  listProcesses(): Readonly<ProcessDefinition>[];
  /** Without a blueprint, the highest active version; the same version from two blueprints is ambiguous. */
  resolveProcess(
    processId: string,
    version?: string,
    blueprint?: ProcessBlueprint | null,
  ): Readonly<ProcessDefinition>;
  /**
   * Everything `start` needs without starting, so a dry run shows it. `profile` turns the resolved process's
   * profile defaults into the effective snapshot; the caller owns profiles, so the engine never calls them.
   */
  prepare(request: RunRequest, profile: (defaults: JsonValue) => ProfileSnapshot): StartInput;
  start(input: StartInput): Promise<AdvanceResult>;
  advance(runId: string): Promise<AdvanceResult>;
  /** `response` answers the run's one pending breakpoint; a blocked run retries its pending hook deliveries. */
  resume(runId: string, response?: JsonValue): Promise<AdvanceResult>;
  /** Halts the run and every run it owns. */
  halt(runId: string, reason: string): Promise<AdvanceResult>;
  /** Posts one effect result without advancing. */
  commitEffect(post: EnginePost): Promise<EffectCommit>;
  /** Posts one effect result, then advances the root run. */
  postEffect(post: EnginePost): Promise<AdvanceResult>;
  resolveUncertain(resolution: EngineResolution): Promise<AdvanceResult>;
}

/** A project root is resolved to an absolute path; user-scope profiles ignore it. */
export interface Profiles {
  validate(document: unknown): ProfileDocument;
  read(scope: ProfileScope, projectRoot: string): ProfileRecord | null;
  write(scope: ProfileScope, projectRoot: string, document: unknown): ProfileRecord;
  /** Merge-patches the latest document (an empty profile when none) under the store's write lock; the result must validate. */
  merge(scope: ProfileScope, projectRoot: string, patch: JsonValue): ProfileRecord;
  /** The validated document `merge` would write, without writing. */
  previewMerge(scope: ProfileScope, projectRoot: string, patch: JsonValue): ProfileDocument;
  /** Process defaults, then the user profile, the project profile and the run patch, merged in that order. */
  snapshot(projectRoot: string, defaults: unknown, runPatch: unknown): ProfileSnapshot;
  render(profile: unknown): string;
}

export interface Blueprints {
  install(sourcePath: string, options: { dryrun: true }): BlueprintPlan;
  install(sourcePath: string, options?: InstallOptions): BlueprintRecord;
  list(name?: string): BlueprintRecord[];
  rollback(name: string): BlueprintRecord;
  remove(name: string, version: string): void;
  doctor(): DoctorReport;
  /**
   * Imports every active blueprint and every blueprint a nonterminal run pins, after verifying content hashes
   * and engine compatibility, and returns their definitions; registering them is the caller's job.
   *
   * @cc [label:product] blueprint-import-identity
   * An install directory only ever holds one content: installs go to a directory named by the content
   * hash, and an installed version is never rewritten in place. So the process module cache cannot mix
   * two contents of a blueprint, and a reinstall loads without a restart. Imports that leave the
   * install directory are outside this guarantee. The registry holds one content per name@version:
   * install re-reads the record under the registry write lock, refuses different content with
   * `content changed`, returns an identical concurrent install, and removes the losing directory.
   */
  loadActive(): Promise<LoadedBlueprints>;
}

/** `modes.ts` exports `modes: Modes`; it takes no inputs. */
export interface Modes {
  policy(mode: OrchestrationMode): Readonly<ModeConfiguration>;
}

/** `status.ts` exports `statusLine: StatusLine`; it takes no inputs. */
export interface StatusLine {
  runLabel(run: RunRecord): string;
  runSentence(run: RunRecord, effects?: readonly EffectRecord[]): string;
}

/** `factory.ts` exports `factoryCommand: FactoryCommand`; it takes no inputs. */
export interface FactoryCommand {
  readonly processId: string;
  flags(args: string): FactoryFlags;
  request(cwd: string, target: string, idea: boolean): FactoryRequest;
}

// ---- factories and composition ----

/** `store/index.ts` exports `createStore`. `readonly` opens an existing database without migrating it. */
export type CreateStore = (options: { path: string; readonly?: boolean }) => Store;

/** `hooks.ts` exports `createHookRegistry`. */
export type CreateHookRegistry = () => HookRegistry;

/** `engine.ts` exports `createEngine`. */
export type CreateEngine = (deps: { store: Store; hooks: HookRegistry; modes: Modes }) => Engine;

/** `profiles.ts` exports `createProfiles`. */
export type CreateProfiles = (deps: { store: Store }) => Profiles;

/** `blueprints.ts` exports `createBlueprints`. Blueprints declare a minimum `engineVersion`. */
export type CreateBlueprints = (deps: {
  store: Store;
  installRoot: string;
  engineVersion: string;
}) => Blueprints;

/** Resolved by the composition root, from the environment or its defaults, before a module needs them. */
export interface OmnipotenceSettings {
  readonly databasePath: string;
  readonly blueprintRoot: string;
  readonly engineVersion: string;
}

export interface OmnipotenceCliModules {
  readonly settings: OmnipotenceSettings;
  readonly createStore: CreateStore;
  readonly createHookRegistry: CreateHookRegistry;
  readonly createEngine: CreateEngine;
  readonly createProfiles: CreateProfiles;
  readonly createBlueprints: CreateBlueprints;
  readonly modes: Modes;
}

/** What `extension.ts` takes. */
export interface OmnipotenceModules extends OmnipotenceCliModules {
  readonly statusLine: StatusLine;
  readonly factoryCommand: FactoryCommand;
}

/** `extension.ts` exports `registerOmnipotence`; `index.ts` calls it with the real modules. */
export type RegisterOmnipotence = (pi: ExtensionAPI, modules: OmnipotenceModules) => void;

/** `cli.ts` exports `runOmnipotenceCli`; it resolves to the process exit code. */
export type RunOmnipotenceCli = (
  argv: readonly string[],
  modules: OmnipotenceCliModules,
) => Promise<number>;

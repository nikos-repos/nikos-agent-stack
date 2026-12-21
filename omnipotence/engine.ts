import { randomUUID } from "node:crypto";
import type {
  AdvanceResult,
  CreateEngine,
  EffectCommit,
  EffectKind,
  EffectRecord,
  Engine,
  EnginePost,
  EngineResolution,
  HookDeliveryRecord,
  HookPhase,
  HookRegistry,
  HookSelector,
  JsonValue,
  Modes,
  ParallelRequest,
  ProcessBlueprint,
  ProcessContext,
  ProcessDefinition,
  ProfileSnapshot,
  RunRecord,
  RunRequest,
  StartInput,
  Store,
} from "./contract.ts";
import {
  assertParallelMaxConcurrency,
  autoApproval,
  EffectExecutionError,
  EffectPending,
  effectValue,
  isTurnBudgetReason,
  PlanPending,
  planContext,
  ProcessBlocked,
  ProcessHalt,
  processHash,
  ProcessRegistry,
  runBlueprint,
  runProcess,
  subprocessRunId,
  terminalResult,
} from "./engine-replay.ts";
import type { ContextTracker } from "./engine-replay.ts";
import { errorMessage, OmnipotenceError } from "./errors.ts";
import {
  assertEffectKey,
  assertValid,
  emptyProfile,
  isTerminal,
  jsonValueOf,
  objectRecord,
  stableJson,
  stringField,
} from "./schema.ts";

class OrchestrationEngine implements Engine {
  private readonly store: Store;
  private readonly hooks: HookRegistry;
  private readonly modes: Modes;
  private readonly processes = new ProcessRegistry();

  constructor(store: Store, hooks: HookRegistry, modes: Modes) {
    this.store = store;
    this.hooks = hooks;
    this.modes = modes;
  }

  private requiredRun(runId: string): RunRecord {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    return run;
  }

  private claimRoot(runId: string): Disposable & { owner: string; epoch: number } {
    const owner = `${process.pid}:${randomUUID()}`;
    const rootRunId = this.store.rootRunId(runId);
    const epoch = this.store.claimRun(rootRunId, owner);
    return {
      owner,
      epoch,
      [Symbol.dispose]: () => {
        if (!this.store.releaseRun(rootRunId, owner, epoch)) {
          throw new Error(`run ${rootRunId} lease ${epoch} could not be released`);
        }
      },
    };
  }

  /**
   * @cc [label:product] engine-lease-release-outcome
   * The root lease is released once, after the operation settles; that one release waits out lock
   * conflicts through the store's busy timeout. A failed release is thrown: after a successful operation
   * it replaces the result, and after a failed one both surface as one SuppressedError whose `error` is
   * the release failure and whose `suppressed` is the operation's error.
   */
  private async withRootLease<Result>(
    runId: string,
    operation: (owner: string, epoch: number) => Promise<Result>,
  ): Promise<Result> {
    using lease = this.claimRoot(runId);
    return await operation(lease.owner, lease.epoch);
  }

  /**
   * @cc [label:product] engine-post-release-run-snapshot
   * `run` is the stored run read after the root lease is released. It is at least as new as
   * the operation's `status` and may be newer. Callers must check `run` before acting on `status`.
   */
  private async withRunSnapshot<Result extends { run: RunRecord }>(
    runId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const result = await this.withRootLease(runId, operation);
    return { ...result, run: this.requiredRun(runId) };
  }

  register(process: Readonly<ProcessDefinition>): void {
    this.processes.register(process);
  }

  listProcesses(): Readonly<ProcessDefinition>[] {
    return this.processes.list();
  }

  resolveProcess(
    processId: string,
    version?: string,
    blueprint?: ProcessBlueprint | null,
  ): Readonly<ProcessDefinition> {
    return this.processes.resolve(processId, version, blueprint);
  }

  private async dispatchPhase(runId: string, phase: HookPhase, input: JsonValue): Promise<void> {
    const results = await this.hooks.dispatch(phase, input, runBlueprint(this.requiredRun(runId)));
    for (const result of results)
      this.store.recordEvent(runId, "hook_completed", jsonValueOf(result));
  }

  private async dispatchHookDelivery(delivery: HookDeliveryRecord): Promise<void> {
    try {
      // the store writes a delivery's blueprint name and version together, so they are both null or both set.
      const result = await this.hooks.dispatchOne(delivery.hookid, delivery.input, {
        version: delivery.hookversion,
        blueprintname: delivery.blueprintname,
        blueprintversion: delivery.blueprintversion,
      });
      this.store.completeHookDelivery(delivery);
      this.store.recordEvent(delivery.runid, "hook_completed", jsonValueOf(result));
    } catch (error) {
      this.store.failHookDelivery(delivery, errorMessage(error));
      throw error;
    }
  }

  private async dispatchResolvedEffect(
    rootRunId: string,
    runId: string,
    effectId: string,
    status: EffectRecord["status"],
  ): Promise<void> {
    const run = this.requiredRun(runId);
    const input = { runid: runId, effectid: effectId, status };
    const existing = this.store.listHookDeliveries(runId, effectId);
    for (const hook of this.hooks.listFor("effect_resolved", runBlueprint(run))) {
      const known = existing.find(
        (delivery) =>
          delivery.hookid === hook.id &&
          delivery.hookversion === hook.version &&
          delivery.blueprintname === (hook.blueprint?.name ?? null) &&
          delivery.blueprintversion === (hook.blueprint?.version ?? null),
      );
      if (known?.state === "completed") continue;
      const delivery =
        known ??
        this.store.recordHookDelivery({
          rootrunid: rootRunId,
          runid: runId,
          effectid: effectId,
          phase: "effect_resolved",
          hookid: hook.id,
          hookversion: hook.version,
          blueprintname: hook.blueprint?.name ?? null,
          blueprintversion: hook.blueprint?.version ?? null,
          status,
          input,
        });
      await this.dispatchHookDelivery(delivery);
    }
  }

  private async postSafe(runId: string, phase: HookPhase, input: JsonValue): Promise<void> {
    try {
      await this.dispatchPhase(runId, phase, input);
    } catch (error) {
      this.store.recordEvent(runId, "hook_failed", { phase, message: errorMessage(error) });
    }
  }

  /**
   * @cc [label:architecture] engine-create-root-lease
   * Creation claims the root before awaiting hooks. A child caller must already hold its root lease.
   */
  private async create(input: StartInput, rootClaimed = false): Promise<RunRecord> {
    const process = this.processes.resolve(
      input.processid,
      input.processversion,
      runBlueprint(input),
    );
    assertValid(process.input, input.input, "run.input");
    const policy = this.modes.policy(input.mode);
    const run = this.store.createRun({
      runid: input.runid,
      detachrunid: input.detachrunid,
      processid: process.id,
      processversion: process.version,
      processhash: processHash(process),
      blueprintname: process.blueprint?.name ?? null,
      blueprintversion: process.blueprint?.version ?? null,
      sessionid: input.sessionid,
      mode: input.mode,
      input: input.input,
      profile: input.profile,
      userprofileversion: input.userprofileversion,
      projectprofileversion: input.projectprofileversion,
      maxturns: process.maxturns,
    });
    if (!policy.execute) return run;
    const runStart = async (): Promise<RunRecord> => {
      try {
        await this.dispatchPhase(run.id, "run_start", {
          processid: process.id,
          processversion: process.version,
          mode: input.mode,
          input: input.input,
        });
        return run;
      } catch (error) {
        const message = errorMessage(error);
        this.store.recordEvent(run.id, "hook_failed", { phase: "run_start", message });
        const failed = this.store.transitionRun(run.id, "failed", null, message);
        await this.postSafe(run.id, "run_failed", { runid: run.id, error: message });
        return failed;
      }
    };
    return rootClaimed ? runStart() : this.withRootLease(run.id, runStart);
  }

  prepare(request: RunRequest, profile: (defaults: JsonValue) => ProfileSnapshot): StartInput {
    const process = this.processes.resolve(request.processid, request.processversion);
    assertValid(process.input, request.input, "run.input");
    const snapshot = profile(process.profiledefaults ?? emptyProfile());
    return {
      processid: process.id,
      processversion: process.version,
      blueprintname: process.blueprint?.name,
      blueprintversion: process.blueprint?.version,
      sessionid: request.sessionid,
      mode: request.mode,
      input: request.input,
      profile: snapshot.effective,
      userprofileversion: snapshot.userprofileversion,
      projectprofileversion: snapshot.projectprofileversion,
    };
  }

  async start(input: StartInput): Promise<AdvanceResult> {
    const run = await this.create(input);
    return this.advance(run.id);
  }

  private async ensureEffect(
    run: RunRecord,
    kind: EffectKind,
    key: string,
    input: JsonValue,
  ): Promise<EffectRecord> {
    assertEffectKey(key);
    if (!this.store.getEffectByKey(run.id, key)) {
      await this.dispatchPhase(run.id, "effect_requested", { runid: run.id, key, kind, input });
    }
    return this.store.requestEffect(run.id, { key, kind, input });
  }

  private async resolveInternalEffect(
    runId: string,
    effect: EffectRecord,
    status: "ok" | "error",
    value: JsonValue,
  ): Promise<EffectRecord> {
    const resolved = this.store.postEffect({
      runid: runId,
      effectid: effect.id,
      fence: effect.fence,
      inputhash: effect.inputhash,
      status,
      ...(status === "ok" ? { value } : { error: value }),
    });
    await this.dispatchResolvedEffect(runId, runId, effect.id, resolved.status);
    return resolved;
  }

  private async parallel(
    run: RunRecord,
    key: string,
    requests: readonly ParallelRequest[],
    maxConcurrency = Math.max(1, requests.length),
  ): Promise<JsonValue[]> {
    assertEffectKey(key);
    assertParallelMaxConcurrency(maxConcurrency);
    if (requests.length === 0) return [];
    const seen = new Set<string>();
    for (const request of requests) {
      if (seen.has(request.key))
        throw new TypeError(`parallel request ${request.key} is duplicated`);
      seen.add(request.key);
    }
    const effects: EffectRecord[] = [];
    const pending: EffectRecord[] = [];
    for (const request of requests) {
      const effectKey = `${key}/${request.key}`;
      const existing = this.store.getEffectByKey(run.id, effectKey);
      if (!existing && pending.length >= maxConcurrency) continue;
      const effect = await this.ensureEffect(run, "task", effectKey, request.input);
      effects.push(effect);
      if (effect.status === "requested" || effect.status === "uncertain") pending.push(effect);
    }
    if (pending.length > 0) {
      if (pending.some((effect) => effect.status === "uncertain")) {
        throw new ProcessBlocked("parallel effect outcome is uncertain");
      }
      throw new EffectPending(pending);
    }
    return effects.map(effectValue);
  }

  private async subprocess(
    run: RunRecord,
    key: string,
    processId: string,
    input: JsonValue,
  ): Promise<JsonValue> {
    assertEffectKey(key);
    const blueprint = runBlueprint(run);
    let childProcess =
      (blueprint ? this.processes.find(processId, undefined, blueprint) : undefined) ??
      this.processes.resolve(processId);
    let parent = this.store.getEffectByKey(run.id, key);
    let childRunId: string;
    let childVersion: string;
    if (!parent) {
      assertValid(childProcess.input, input, "run.input");
      childVersion = childProcess.version;
      childRunId = subprocessRunId(run.id, key, processId, childVersion, input);
      parent = await this.ensureEffect(run, "subprocess", key, {
        processid: processId,
        processversion: childVersion,
        blueprintname: childProcess.blueprint?.name ?? null,
        blueprintversion: childProcess.blueprint?.version ?? null,
        input,
        childrunid: childRunId,
      });
    } else {
      if (parent.kind !== "subprocess") throw new Error(`effect ${key} is not a subprocess`);
      const stored = objectRecord(parent.input, `effect ${key} input`);
      if (stored.processid !== processId || stableJson(stored.input) !== stableJson(input)) {
        throw new Error(`effect ${key} input changed during replay`);
      }
      if (typeof stored.childrunid !== "string") throw new Error(`effect ${key} has no child run`);
      if (typeof stored.processversion !== "string")
        throw new Error(`effect ${key} has no child version`);
      childRunId = stored.childrunid;
      childVersion = stored.processversion;
      childProcess = this.processes.resolve(
        processId,
        childVersion,
        typeof stored.blueprintname === "string" && typeof stored.blueprintversion === "string"
          ? { name: stored.blueprintname, version: stored.blueprintversion }
          : undefined,
      );
    }
    if (!this.store.getRun(childRunId)) {
      await this.create(
        {
          runid: childRunId,
          processid: processId,
          processversion: childVersion,
          blueprintname: childProcess.blueprint?.name,
          blueprintversion: childProcess.blueprint?.version,
          sessionid: null,
          mode: run.mode,
          input,
          profile: run.profile,
          userprofileversion: run.userprofileversion,
          projectprofileversion: run.projectprofileversion,
        },
        true,
      );
    }

    if (parent.status === "resolved_ok") return parent.value;
    if (parent.status === "resolved_error" || parent.status === "cancelled")
      throw new EffectExecutionError(parent);
    const childResult = await this.advanceClaimed(childRunId);
    if (childResult.status === "waiting") throw new EffectPending(childResult.effects);
    if (childResult.status === "blocked")
      throw new ProcessBlocked(`child ${childRunId} blocked: ${childResult.reason}`);
    if (childResult.status === "failed") {
      await this.resolveInternalEffect(run.id, parent, "error", {
        childrunid: childRunId,
        error: childResult.error,
      });
      throw new EffectExecutionError(this.store.getEffect(run.id, parent.id) ?? parent);
    }
    if (childResult.status === "halted") {
      await this.resolveInternalEffect(run.id, parent, "error", {
        childrunid: childRunId,
        error: childResult.reason,
      });
      throw new EffectExecutionError(this.store.getEffect(run.id, parent.id) ?? parent);
    }
    const resolved = await this.resolveInternalEffect(run.id, parent, "ok", childResult.output);
    return effectValue(resolved);
  }

  private async sleep(run: RunRecord, key: string, until: string): Promise<void> {
    const deadline = Date.parse(until);
    if (!Number.isFinite(deadline)) throw new TypeError("sleep.until: expected iso timestamp");
    const effect = await this.ensureEffect(run, "sleep", key, {
      until: new Date(deadline).toISOString(),
    });
    if (effect.status === "requested" && Date.now() >= deadline) {
      await this.resolveInternalEffect(run.id, effect, "ok", null);
      return;
    }
    effectValue(effect);
  }

  private async breakpoint(run: RunRecord, key: string, input: JsonValue): Promise<JsonValue> {
    const approval = autoApproval(run, input, this.modes);
    if (approval) return approval;
    return effectValue(await this.ensureEffect(run, "breakpoint", key, input));
  }

  private async processHook(
    run: RunRecord,
    key: string,
    hookId: string,
    input: JsonValue,
  ): Promise<JsonValue> {
    const existing = this.store.getEffectByKey(run.id, key);
    let selector: HookSelector;
    if (existing) {
      const path = `effect ${key} input`;
      const stored = objectRecord(existing.input, path);
      if (stored.hookid !== hookId || stableJson(stored.input) !== stableJson(input)) {
        throw new Error(`effect ${key} input changed during replay`);
      }
      const version = stringField(stored, "hookversion", path);
      const { blueprintname, blueprintversion } = stored;
      if (blueprintname !== null && typeof blueprintname !== "string") {
        throw new TypeError(`${path}.blueprintname: expected string or null`);
      }
      if (blueprintversion !== null && typeof blueprintversion !== "string") {
        throw new TypeError(`${path}.blueprintversion: expected string or null`);
      }
      selector = { version, blueprintname, blueprintversion };
    } else {
      const blueprint = runBlueprint(run);
      const selected = this.hooks.resolve(
        hookId,
        blueprint ? { blueprintname: blueprint.name, blueprintversion: blueprint.version } : {},
      );
      selector = {
        version: selected.version,
        blueprintname: selected.blueprint?.name ?? null,
        blueprintversion: selected.blueprint?.version ?? null,
      };
    }
    const selected = this.hooks.resolve(hookId, selector);
    if (
      selected.blueprint &&
      (run.blueprintname !== selected.blueprint.name ||
        run.blueprintversion !== selected.blueprint.version)
    ) {
      throw new Error(
        `hook ${hookId} is scoped to blueprint ${selected.blueprint.name}@${selected.blueprint.version}`,
      );
    }
    const effect = await this.ensureEffect(run, "hook", key, {
      hookid: hookId,
      hookversion: selected.version,
      blueprintname: selected.blueprint?.name ?? null,
      blueprintversion: selected.blueprint?.version ?? null,
      input,
    });
    if (effect.status !== "requested") return effectValue(effect);
    const result = await this.hooks.dispatchOne(hookId, input, selector);
    const resolved = await this.resolveInternalEffect(run.id, effect, "ok", result.output);
    return effectValue(resolved);
  }

  private context(run: RunRecord, track: ContextTracker): ProcessContext {
    return {
      runid: run.id,
      parent: this.store.parentProcessContext(run.id),
      task: (key, input) =>
        track(async () => effectValue(await this.ensureEffect(run, "task", key, input))),
      parallel: (key, requests, maxConcurrency) =>
        track(() => this.parallel(run, key, requests, maxConcurrency)),
      subprocess: (key, processId, input) =>
        track(() => this.subprocess(run, key, processId, input)),
      sleep: (key, until) => track(() => this.sleep(run, key, until)),
      breakpoint: (key, input) => track(() => this.breakpoint(run, key, input)),
      hook: (key, hookId, input) => track(() => this.processHook(run, key, hookId, input)),
      halt(reason, payload = null): never {
        throw new ProcessHalt(reason, jsonValueOf(payload, "halt payload"));
      },
      profile: run.profile,
    };
  }

  private async block(runId: string, reason: string): Promise<AdvanceResult> {
    let run = this.requiredRun(runId);
    if (run.status !== "blocked") run = this.store.transitionRun(runId, "blocked", null, reason);
    await this.postSafe(runId, "run_blocked", { runid: runId, reason });
    return { status: "blocked", run, reason };
  }

  private async haltClaimed(runId: string, reason: string): Promise<AdvanceResult> {
    this.requiredRun(runId);
    for (const ownedRunId of this.store.ownedRunIds(runId).reverse()) {
      const run = this.requiredRun(ownedRunId);
      if (isTerminal(run.status)) continue;
      this.store.bumpFence(run.id);
      const halted = this.store.transitionRun(run.id, "halted", null, reason);
      await this.postSafe(run.id, "run_halted", { runid: halted.id, reason, payload: null });
    }
    const current = this.requiredRun(runId);
    return terminalResult(current) ?? { status: "halted", run: current, reason };
  }

  async halt(runId: string, reason: string): Promise<AdvanceResult> {
    return this.withRunSnapshot(runId, () => this.haltClaimed(runId, reason));
  }

  async advance(runId: string): Promise<AdvanceResult> {
    return this.withRunSnapshot(runId, () => this.advanceClaimed(runId));
  }

  private async advanceClaimed(runId: string): Promise<AdvanceResult> {
    let run = this.requiredRun(runId);
    const policy = this.modes.policy(run.mode);
    const terminal = terminalResult(run);
    if (terminal) {
      if (
        terminal.status !== "blocked" ||
        !policy.persistent ||
        !isTurnBudgetReason(run.blockedreason)
      ) {
        return terminal;
      }
      run = this.store.transitionRun(runId, "running");
    }
    const process = this.processes.resolve(run.processid, run.processversion, runBlueprint(run));
    if (processHash(process) !== run.processhash)
      return this.block(runId, "process source changed during replay");

    if (run.status === "created") run = this.store.transitionRun(runId, "running");
    if (!policy.persistent && run.status === "running" && run.turns > run.maxturns) {
      return this.block(runId, `turn budget ${run.maxturns} exhausted`);
    }

    try {
      if (policy.execute) {
        await this.dispatchPhase(runId, "before_advance", {
          runid: runId,
          status: run.status,
          turns: run.turns,
        });
      }
      const output = jsonValueOf(
        await runProcess(process, run, (track) =>
          policy.execute
            ? this.context(run, track)
            : planContext(run, this.store.parentProcessContext(run.id), track, this.modes),
        ),
        "process output",
      );
      assertValid(process.output, output, "process.output");
      const completed = this.store.transitionRun(runId, "completed", output);
      if (policy.execute) await this.postSafe(runId, "run_completed", { runid: runId, output });
      return { status: "completed", run: completed, output };
    } catch (error) {
      if (error instanceof PlanPending) {
        const plan = { effects: error.requests };
        const completed = this.store.transitionRun(runId, "completed", plan);
        return { status: "completed", run: completed, output: plan };
      }
      if (error instanceof EffectPending) {
        const current = this.store.getRun(runId);
        if (!current) throw new Error(`run ${runId} disappeared`);
        const waitStatus = error.effects.some((effect) => effect.kind === "breakpoint")
          ? "waiting_for_user"
          : "waiting_effect";
        const waiting =
          current.status === waitStatus ? current : this.store.transitionRun(runId, waitStatus);
        return { status: "waiting", run: waiting, effects: error.effects };
      }
      if (error instanceof ProcessHalt) {
        const halted = this.store.transitionRun(runId, "halted", error.payload, error.message);
        await this.postSafe(runId, "run_halted", {
          runid: runId,
          reason: error.message,
          payload: error.payload,
        });
        return { status: "halted", run: halted, reason: error.message };
      }
      if (
        error instanceof ProcessBlocked ||
        (error instanceof OmnipotenceError && error.code === "hook_failed")
      ) {
        return this.block(runId, error.message);
      }
      const message = errorMessage(error);
      const failed = this.store.transitionRun(runId, "failed", null, message);
      await this.postSafe(runId, "run_failed", { runid: runId, error: message });
      return { status: "failed", run: failed, error: message };
    }
  }

  async commitEffect(post: EnginePost): Promise<EffectCommit> {
    return this.withRunSnapshot(post.rootrunid, () => this.commitEffectClaimed(post));
  }

  private async commitEffectClaimed(post: EnginePost): Promise<EffectCommit> {
    if (!this.store.ownedRunIds(post.rootrunid).includes(post.runid)) {
      throw new Error(`effect run ${post.runid} is not owned by root run ${post.rootrunid}`);
    }
    const previous = this.store.getEffect(post.runid, post.effectid);
    const effect = this.store.postEffect(post);
    const duplicate = previous !== null && previous.status !== "requested";
    if (!duplicate) {
      try {
        await this.dispatchResolvedEffect(post.rootrunid, post.runid, post.effectid, effect.status);
      } catch (error) {
        const message = errorMessage(error);
        const blocked = await this.block(post.rootrunid, message);
        if (blocked.status !== "blocked") throw new Error(message);
        return { status: "blocked", run: blocked.run, effect, reason: blocked.reason };
      }
    }
    const run = this.requiredRun(post.rootrunid);
    if (run.status === "blocked") {
      return { status: "blocked", run, effect, reason: run.blockedreason ?? "run blocked" };
    }
    return { status: duplicate ? "duplicate" : "committed", run, effect };
  }

  private async postEffectClaimed(post: EnginePost): Promise<AdvanceResult> {
    const committed = await this.commitEffectClaimed(post);
    if (committed.status === "blocked") {
      return { status: "blocked", run: committed.run, reason: committed.reason ?? "run blocked" };
    }
    return this.advanceClaimed(post.rootrunid);
  }

  async postEffect(post: EnginePost): Promise<AdvanceResult> {
    return this.withRunSnapshot(post.rootrunid, () => this.postEffectClaimed(post));
  }

  private async resumeClaimed(runId: string, response?: JsonValue): Promise<AdvanceResult> {
    const run = this.requiredRun(runId);
    const terminal = terminalResult(run);
    if (terminal && terminal.status !== "blocked") return terminal;
    const ownedEffects = this.store
      .ownedRunIds(runId)
      .flatMap((ownedRunId) => this.store.listEffects(ownedRunId));
    const uncertain = ownedEffects.find((effect) => effect.status === "uncertain");
    if (uncertain) {
      const message = "run has an uncertain effect; resolve it explicitly";
      throw new OmnipotenceError("effect_uncertain", message, { runId: uncertain.runid });
    }

    if (run.status === "waiting_for_user") {
      const breakpoints = ownedEffects.filter(
        (effect) => effect.kind === "breakpoint" && effect.status === "requested",
      );
      if (breakpoints.length > 1) throw new Error(`run ${runId} has multiple pending breakpoints`);
      const breakpoint = breakpoints[0];
      if (!breakpoint) throw new Error(`run ${runId} has no pending breakpoint`);
      if (response === undefined) throw new Error(`run ${runId} requires a breakpoint response`);
      return this.postEffectClaimed({
        rootrunid: runId,
        runid: breakpoint.runid,
        effectid: breakpoint.id,
        fence: breakpoint.fence,
        inputhash: breakpoint.inputhash,
        status: "ok",
        value: response,
      });
    }

    if (run.status === "blocked") {
      // a blocked run first retries every pending hook delivery its ownership tree recorded.
      const retried = new Set<string>();
      try {
        for (const delivery of this.store.pendingHookDeliveries(this.store.ownedRunIds(runId))) {
          await this.dispatchHookDelivery(delivery);
          retried.add(delivery.runid);
        }
      } catch (error) {
        return this.block(runId, errorMessage(error));
      }
      for (const retriedRunId of retried) {
        if (retriedRunId === runId) continue;
        const retriedRun = this.store.getRun(retriedRunId);
        if (retriedRun?.status === "blocked") this.store.transitionRun(retriedRunId, "running");
      }
      if (!this.modes.policy(run.mode).persistent && isTurnBudgetReason(run.blockedreason)) {
        this.store.extendTurnBudget(runId, Math.max(1, run.turns + 1 - run.maxturns));
      }
      this.store.transitionRun(runId, "running");
    }
    return this.advanceClaimed(runId);
  }

  async resume(runId: string, response?: JsonValue): Promise<AdvanceResult> {
    return this.withRunSnapshot(runId, () => this.resumeClaimed(runId, response));
  }

  async resolveUncertain(resolution: EngineResolution): Promise<AdvanceResult> {
    return this.withRunSnapshot(resolution.rootrunid, async () => {
      if (!this.store.ownedRunIds(resolution.rootrunid).includes(resolution.runid)) {
        throw new Error(
          `effect run ${resolution.runid} is not owned by root run ${resolution.rootrunid}`,
        );
      }
      // the store's fence checks without its payload checks, which the write after the hook makes.
      const run = this.requiredRun(resolution.runid);
      if (run.fence !== resolution.fence) {
        const message = `stale fence ${resolution.fence}; current fence is ${run.fence}`;
        throw new OmnipotenceError("stale_fence", message, { runId: run.id });
      }
      const effect = this.store.getEffect(run.id, resolution.effectid);
      if (!effect) throw new Error(`effect ${resolution.effectid} does not exist`);
      if (effect.fence !== resolution.fence) {
        const message = `stale effect fence ${effect.fence}; current fence is ${resolution.fence}`;
        throw new OmnipotenceError("stale_fence", message, { runId: run.id });
      }
      if (effect.inputhash !== resolution.inputhash) {
        const message = `effect ${effect.id} input hash mismatch`;
        throw new OmnipotenceError("input_hash_mismatch", message, { runId: run.id });
      }
      if (effect.status !== "uncertain") {
        const message = `effect ${effect.id} is not uncertain`;
        throw new OmnipotenceError("effect_not_uncertain", message, { runId: run.id });
      }
      const root = this.requiredRun(resolution.rootrunid);
      try {
        await this.dispatchPhase(resolution.runid, "recovery", {
          runid: resolution.runid,
          effectid: resolution.effectid,
          decision: resolution.decision,
        });
      } catch (error) {
        return this.block(resolution.rootrunid, errorMessage(error));
      }
      if (!this.modes.policy(root.mode).persistent && root.turns >= root.maxturns) {
        this.store.extendTurnBudget(root.id, Math.max(1, root.turns + 1 - root.maxturns));
      }
      const resolved = this.store.resolveUncertain(resolution);
      try {
        await this.dispatchResolvedEffect(
          resolution.rootrunid,
          resolution.runid,
          resolution.effectid,
          resolved.status,
        );
      } catch (error) {
        return this.block(resolution.rootrunid, errorMessage(error));
      }
      return this.advanceClaimed(resolution.rootrunid);
    });
  }
}

export const createEngine: CreateEngine = ({ store, hooks, modes }) =>
  new OrchestrationEngine(store, hooks, modes);

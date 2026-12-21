// The run runtime behind the omp extension: the serialized operation queue, blueprint loading,
// hidden-turn dispatch, sleep timers, the session stop and recovery. `extension.ts` is its only importer.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { installStop } from "../stop-slot.ts";
import type { StopContext, StopDecision, StopEvent } from "../stop-slot.ts";
import type {
  AdvanceResult,
  Blueprints,
  EffectRecord,
  Engine,
  HookRegistry,
  OmnipotenceModules,
  RunRecord,
  Store,
} from "./contract.ts";
import { OmnipotenceError, errorMessage } from "./errors.ts";
import { isTerminal, stableJson } from "./schema.ts";

/** The part of an omp command, tool or event context the extension reads. */
export interface HostContext {
  cwd: string;
  sessionManager?: {
    getSessionId?(): string;
  };
  ui?: {
    notify?(message: string, type?: string): void;
    setStatus?(key: string, text: string): void;
  };
}

type WaitingResult = Extract<AdvanceResult, { status: "waiting" }>;

const stateEntry = "nikos-agent-stack.omnipotence.state";
const effectMessage = "nikos-agent-stack.omnipotence.effect";
const maximumTimerDelay = 2_147_483_647;

const logBackground = (error: unknown): void => {
  console.error("omnipotence background operation failed", error);
};

// re-arm delays after another engine's lease blocked an operation: 25 ms, doubling up to 1 s.
function leaseRetryDelays(): () => number {
  let delay = 25;
  return () => {
    const current = delay;
    delay = Math.min(1_000, delay * 2);
    return current;
  };
}

// only another engine's lease on this very root run is worth a retry; any other failure surfaces.
function leasedBy(error: unknown, rootRunId: string): boolean {
  return (
    error instanceof OmnipotenceError && error.code === "run_leased" && error.runId === rootRunId
  );
}

export function sessionIdOf(context: HostContext): string {
  const id = context.sessionManager?.getSessionId?.();
  if (!id) throw new Error("omnipotence requires an omp session id");
  return id;
}

// a real type guard, not an alias: `effects` lives only on the waiting arm of AdvanceResult,
// so every reader of result.effects has to pass through this to be honest about the union.
function waiting(result: AdvanceResult): result is WaitingResult {
  return result.status === "waiting";
}

// sleep and breakpoint are the two kinds the extension itself resolves. everything else is
// "external": a human or the model has to perform it and post a result back.
function isControl(effect: EffectRecord): boolean {
  return effect.kind === "sleep" || effect.kind === "breakpoint";
}

function isUndispatched(effect: EffectRecord): boolean {
  return effect.dispatchingat === null && effect.dispatchedat === null;
}

/** One extension instance's runtime. It owns the store it is handed and closes it at shutdown. */
export class OmnipotenceHost {
  private readonly pi: ExtensionAPI;
  private readonly store: Store;
  private readonly modules: OmnipotenceModules;
  private readonly blueprints: Blueprints;
  private hooks: HookRegistry;
  private current: Engine;
  private loading: Promise<void> | undefined;
  private closed = false;
  private activeSessionId: string | undefined;
  private releaseStop: (() => void) | undefined;
  private operations = Promise.resolve();
  private readonly sleepTimers = new Map<
    string,
    { timer: Timer; fence: number; sessionId: string | null }
  >();
  private recoveryTimer: Timer | undefined;
  private recoveryGeneration = 0;

  constructor(pi: ExtensionAPI, store: Store, modules: OmnipotenceModules) {
    this.pi = pi;
    this.store = store;
    this.modules = modules;
    this.blueprints = modules.createBlueprints({
      store,
      installRoot: modules.settings.blueprintRoot,
      engineVersion: modules.settings.engineVersion,
    });
    this.hooks = modules.createHookRegistry();
    this.current = modules.createEngine({ store, hooks: this.hooks, modes: modules.modes });
  }

  /** The engine holding the loaded blueprints; a failed load replaces it, so read it per use. */
  get engine(): Engine {
    return this.current;
  }

  /**
   * @cc [label:architecture] omnipotence-instance-operations
   * Engine work, including blueprint registration, must enter through this queue.
   * Shutdown rejects new work and drains accepted work before closing the store.
   */
  serialize<Result>(operation: () => Result | Promise<Result>): Promise<Result> {
    if (this.closed) return Promise.reject(new Error("omnipotence is shut down"));
    const pending = this.operations.then(operation);
    this.operations = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  /** Loads and registers the active blueprints once; a failure resets engine and hooks for a retry. */
  ensureLoaded(): Promise<void> {
    this.loading ??= this.load().catch((error: unknown) => {
      this.loading = undefined;
      this.hooks = this.modules.createHookRegistry();
      this.current = this.modules.createEngine({
        store: this.store,
        hooks: this.hooks,
        modes: this.modules.modes,
      });
      throw error;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const loaded = await this.blueprints.loadActive();
    for (const definition of loaded.processes) this.current.register(definition);
    for (const hook of loaded.hooks) this.hooks.register(hook);
  }

  appendState(run: RunRecord, status: string = run.status): void {
    if (this.closed || run.sessionid !== this.activeSessionId) return;
    this.pi.appendEntry(stateEntry, {
      runid: run.id,
      status,
      runstatus: run.status,
    });
  }

  /** Appends the run's status unguarded; the caller checked the run belongs to the active session. */
  recordStatus(run: RunRecord): void {
    this.pi.appendEntry(stateEntry, { runid: run.id, status: run.status });
  }

  // records the stored state that superseded a waiting result, which its own snapshot can predate.
  private appendSupersededState(result: AdvanceResult): void {
    const run = waiting(result) ? this.store.getRun(result.run.id) : null;
    if (run && (run.status === "blocked" || isTerminal(run.status))) this.appendState(run);
  }

  stale(result: AdvanceResult): boolean {
    if (this.closed || result.run.sessionid !== this.activeSessionId) return true;
    if (isTerminal(result.status)) return false;
    const current = this.store.getRun(result.run.id)?.status;
    return (
      isTerminal(current) ||
      (result.status === "waiting" &&
        (current === "blocked" ||
          (result.run.status !== "waiting_effect" && result.run.status !== "waiting_for_user")))
    );
  }

  // the one question every dispatch retry path asks: is this effect still worth acting on?
  private effectStillPending(rootRunId: string, effect: EffectRecord): boolean {
    const current = this.store.getEffect(effect.runid, effect.id);
    const root = this.store.getRun(rootRunId);
    return current?.status === "requested" && root !== null && !isTerminal(root.status);
  }

  // one budget line for the root and for each child run owning a claimed effect: resolving a
  // child's subprocess effect spends a root turn too. `turns` already counts the current turn and
  // the engine blocks a non-persistent run once turns > maxturns. resume extends only the root's
  // budget, so only the root's line points at it.
  private pendingMessage(root: RunRecord, effects: EffectRecord[]): string {
    const runIds = new Set([root.id, ...effects.map((effect) => effect.runid)]);
    const budgets = [...runIds].map((runId) => {
      const run = runId === root.id ? root : this.store.getRun(runId);
      if (!run) throw new Error(`run ${runId} disappeared`);
      const label = run === root ? `run ${run.id}` : `child run ${run.id}`;
      if (this.modules.modes.policy(run.mode).persistent)
        return `turn budget of ${label}: unbounded in ${run.mode} mode.`;
      const used = `turn budget of ${label}: ${run.turns} of ${run.maxturns} turns used; it blocks after turn ${run.maxturns}`;
      return run === root
        ? `${used} until the user resumes it with /omnipotence-resume.`
        : `${used}.`;
    });
    return [
      `active omnipotence run: ${root.id}`,
      `effective profile: ${stableJson(root.profile)}`,
      ...budgets,
      "perform each committed effect below with normal omp tools and approvals.",
      "after each effect, call omnipotence_result with its exact run id, effect id, fence, status, and result.",
      stableJson(
        effects.map((effect) => ({
          runid: effect.runid,
          effectid: effect.id,
          fence: effect.fence,
          inputhash: effect.inputhash,
          key: effect.key,
          kind: effect.kind,
          input: effect.input,
        })),
      ),
    ].join("\n");
  }

  private blockRun(runId: string, reason: string): RunRecord | null {
    let run = this.store.getRun(runId);
    if (!run || isTerminal(run.status)) return null;
    if (run.status !== "blocked") {
      try {
        run = this.store.transitionRun(run.id, "blocked", null, reason);
      } catch (error) {
        const current = this.store.getRun(runId);
        if (!current || isTerminal(current.status)) return null;
        throw error;
      }
    }
    return run;
  }

  private scheduleSleep(
    rootRunId: string,
    effect: EffectRecord,
    ownerSessionId: string | null,
  ): boolean {
    const existing = this.sleepTimers.get(effect.id);
    if (this.closed || ownerSessionId !== this.activeSessionId || existing?.fence === effect.fence)
      return false;
    if (existing) clearTimeout(existing.timer);
    if (!effect.input || typeof effect.input !== "object" || Array.isArray(effect.input)) {
      throw new Error(`sleep effect ${effect.id} has invalid input`);
    }
    const until = effect.input.until;
    if (typeof until !== "string" || !Number.isFinite(Date.parse(until))) {
      throw new Error(`sleep effect ${effect.id} has invalid deadline`);
    }
    let claimed = false;
    if (isUndispatched(effect)) {
      try {
        const claim = this.store.claimEffectDispatching(
          effect.runid,
          effect.id,
          effect.fence,
          rootRunId,
        );
        if (!claim.claimed) return false;
        claimed = true;
      } catch (error) {
        if (!this.effectStillPending(rootRunId, effect)) return false;
        throw error;
      }
    }
    const deadline = Date.parse(until);
    const leaseRetryDelay = leaseRetryDelays();
    const arm = (delay = Math.min(maximumTimerDelay, Math.max(0, deadline - Date.now()))): void => {
      if (this.closed || ownerSessionId !== this.activeSessionId) return;
      const timer = setTimeout(() => {
        const current = this.sleepTimers.get(effect.id);
        if (!current || current.fence !== effect.fence || current.timer !== timer) return;
        this.sleepTimers.delete(effect.id);
        if (this.closed || ownerSessionId !== this.activeSessionId) return;
        if (Date.now() < deadline) {
          arm();
          return;
        }
        void finish().catch(logBackground);
      }, delay);
      timer.unref();
      this.sleepTimers.set(effect.id, { timer, fence: effect.fence, sessionId: ownerSessionId });
    };
    const finish = (): Promise<void> =>
      this.serialize(async () => {
        if (this.closed || ownerSessionId !== this.activeSessionId) return;
        try {
          const result = await this.current.postEffect({
            rootrunid: rootRunId,
            runid: effect.runid,
            effectid: effect.id,
            fence: effect.fence,
            inputhash: effect.inputhash,
            status: "ok",
            value: null,
          });
          this.schedule(result);
        } catch (error) {
          if (this.closed || ownerSessionId !== this.activeSessionId) return;
          const leased = leasedBy(error, rootRunId);
          if (leased || (error instanceof OmnipotenceError && error.code === "stale_fence")) {
            const current = this.store.getEffect(effect.runid, effect.id);
            if (current?.fence !== effect.fence) return;
            if (leased) {
              arm(leaseRetryDelay());
              return;
            }
          }
          // a lease release can fail after the post committed; a settled effect is logged, not blocked.
          if (!this.effectStillPending(rootRunId, effect)) {
            logBackground(error);
            return;
          }
          const blocked = this.blockRun(rootRunId, errorMessage(error));
          if (blocked) this.recordStatus(blocked);
        }
      });
    arm();
    if (claimed) this.store.markEffectDispatched(effect.runid, effect.id, effect.fence);
    return true;
  }

  /**
   * Arms sleeps and hands undispatched external effects to the model in one hidden turn: claim each
   * effect, send the turn, then acknowledge the claims; a failed send reverts them.
   */
  schedule(result: AdvanceResult): boolean {
    if (!waiting(result)) {
      this.appendState(result.run, result.status);
      return false;
    }
    if (this.stale(result)) {
      this.appendSupersededState(result);
      return false;
    }
    let scheduled = false;
    const requested = result.effects.filter((effect) => effect.status === "requested");
    for (const effect of requested.filter((entry) => entry.kind === "sleep")) {
      const sleepScheduled = this.scheduleSleep(result.run.id, effect, result.run.sessionid);
      scheduled = sleepScheduled || scheduled;
    }
    const external = requested.filter((effect) => !isControl(effect) && isUndispatched(effect));
    if (external.length > 0) {
      const claimed: EffectRecord[] = [];
      const blockDispatch = (reason: string): boolean => {
        const run = this.blockRun(result.run.id, reason);
        if (!run) return false;
        this.appendState(run);
        return true;
      };
      const revertClaims = (): void => {
        for (const effect of claimed) {
          if (!this.effectStillPending(result.run.id, effect)) continue;
          this.store.revertEffectDispatch(effect.runid, effect.id, effect.fence);
        }
      };
      for (const effect of external) {
        try {
          const claim = this.store.claimEffectDispatching(
            effect.runid,
            effect.id,
            effect.fence,
            result.run.id,
          );
          if (claim.claimed) claimed.push(claim.effect);
        } catch (error) {
          if (!this.effectStillPending(result.run.id, effect)) continue;
          revertClaims();
          const message = errorMessage(error);
          if (!blockDispatch(`hidden-turn dispatch intent failed: ${message}`)) return scheduled;
          throw error;
        }
      }
      // the run can be blocked between two claims; none of the batch is sent then.
      if (this.stale(result)) {
        revertClaims();
        return scheduled;
      }
      if (claimed.length > 0) {
        try {
          this.pi.sendMessage(
            {
              customType: effectMessage,
              content: this.pendingMessage(result.run, claimed),
              display: false,
              details: { runid: result.run.id, effectids: claimed.map((effect) => effect.id) },
            },
            { deliverAs: "nextTurn", triggerTurn: true },
          );
        } catch (error) {
          revertClaims();
          const message = errorMessage(error);
          if (blockDispatch(`hidden-turn scheduling failed: ${message}`)) throw error;
          return scheduled;
        }
        try {
          for (const effect of claimed) {
            this.store.markEffectDispatched(effect.runid, effect.id, effect.fence);
          }
        } catch (error) {
          const message = errorMessage(error);
          if (blockDispatch(`hidden-turn dispatch acknowledgement failed: ${message}`)) throw error;
          return scheduled;
        }
        scheduled = true;
      }
    }
    if (!this.stale(result)) this.appendState(result.run, result.status);
    return scheduled;
  }

  showStatus(context: HostContext, run: RunRecord | null, effects?: readonly EffectRecord[]): void {
    try {
      context.ui?.setStatus?.(
        "omnipotence",
        run ? `𓂀 ${this.modules.statusLine.runSentence(run, effects)}` : "𓂀",
      );
    } catch (error) {
      logBackground(error);
    }
  }

  say(context: HostContext, text: string): void {
    context.ui?.notify?.(text, "info");
  }

  announce(
    context: HostContext,
    run: RunRecord | null,
    effects?: readonly EffectRecord[],
    prefix?: string,
  ): void {
    this.showStatus(context, run, effects);
    if (!run) {
      this.say(context, "no active omnipotence run");
      return;
    }
    const sentence = this.modules.statusLine.runSentence(run, effects);
    this.say(context, prefix ? `${prefix} — ${sentence}` : sentence);
  }

  /** Schedules a command's result, then shows it unless a newer state superseded it. */
  present(context: HostContext, result: AdvanceResult, prefix?: string): void {
    this.schedule(result);
    if (!this.stale(result))
      this.announce(context, result.run, waiting(result) ? result.effects : undefined, prefix);
  }

  private decideStop(event: StopEvent, context: StopContext): Promise<StopDecision> {
    return this.serialize<StopDecision>(async () => {
      if (this.closed || context.sessionId !== this.activeSessionId) return;
      const run = this.store.getSessionRun(context.sessionId);
      if (!run) return;
      await this.ensureLoaded();
      const result = await this.current.advance(run.id);
      // another process can block the run at any point after the advance.
      const blockedSince = (): StopDecision => {
        const current = this.store.getRun(run.id);
        if (event.stop_hook_active || !waiting(result) || current?.status !== "blocked") return;
        if (this.closed || current.sessionid !== this.activeSessionId) return;
        return { decision: "block", reason: current.blockedreason ?? "run blocked" };
      };
      if (this.stale(result)) {
        this.appendSupersededState(result);
        return blockedSince();
      }
      if (!waiting(result) || result.run.status === "waiting_for_user") {
        this.appendState(result.run, result.status);
        if (result.status === "blocked" && !event.stop_hook_active) {
          return { decision: "block", reason: result.reason };
        }
        return;
      }
      const dispatching = result.effects.find(
        (effect) =>
          effect.status === "requested" &&
          !isControl(effect) &&
          effect.dispatchingat !== null &&
          effect.dispatchedat === null,
      );
      if (dispatching) {
        if (event.stop_hook_active) return;
        return {
          decision: "block",
          reason: `active omnipotence run ${result.run.id} has unknown scheduling outcome for effect ${dispatching.id}`,
        };
      }
      if (this.schedule(result)) return;
      if (this.stale(result)) return blockedSince();
      if (event.stop_hook_active) return;
      const missing = result.effects.find(
        (effect) => effect.status === "requested" && !isControl(effect),
      );
      if (!missing) return;
      return {
        decision: "block",
        reason: `active omnipotence run ${result.run.id} still needs result for effect ${missing.id}`,
      };
    });
  }

  /** Adopts the context's session (installing its stop), then recovers its run; a lease conflict retries. */
  recover(context: HostContext): Promise<void> {
    if (this.closed) return Promise.resolve();
    const ownerSessionId = sessionIdOf(context);
    if (this.activeSessionId !== ownerSessionId) {
      this.releaseStop?.();
      this.activeSessionId = ownerSessionId;
      this.releaseStop = installStop("omnipotence", ownerSessionId, (event, stopContext) =>
        this.decideStop(event, stopContext),
      );
      for (const [effectId, entry] of this.sleepTimers) {
        if (entry.sessionId === ownerSessionId) continue;
        clearTimeout(entry.timer);
        this.sleepTimers.delete(effectId);
      }
    }
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const generation = ++this.recoveryGeneration;
    const isCurrent = (): boolean =>
      !this.closed &&
      this.activeSessionId === ownerSessionId &&
      this.recoveryGeneration === generation;
    const leaseRetryDelay = leaseRetryDelays();
    let unsafeAtStart: Set<string> | undefined;
    const attempt = (): Promise<void> =>
      this.serialize(async () => {
        if (!isCurrent()) return;
        const run = this.store.getSessionRun(ownerSessionId);
        this.showStatus(context, run);
        if (!run) return;
        const marked = (unsafeAtStart ??= this.dispatchMarks(run.id));
        await this.ensureLoaded();
        if (!isCurrent()) return;
        try {
          await this.recoverRun(run.id, marked, isCurrent);
        } catch (error) {
          if (!isCurrent()) return;
          if (!leasedBy(error, run.id)) throw error;
          const timer = setTimeout(() => {
            if (this.recoveryTimer !== timer || !isCurrent()) return;
            this.recoveryTimer = undefined;
            void attempt().catch(logBackground);
          }, leaseRetryDelay());
          timer.unref();
          this.recoveryTimer = timer;
        }
      });
    return attempt();
  }

  // only dispatch marks present when this recovery began can be left over from a crash.
  private dispatchMarks(rootRunId: string): Set<string> {
    const marked = new Set<string>();
    for (const ownedRunId of this.store.ownedRunIds(rootRunId)) {
      for (const effect of this.store.listEffects(ownedRunId)) {
        if (effect.dispatchingat !== null || effect.dispatchedat !== null) marked.add(effect.id);
      }
    }
    return marked;
  }

  private async recoverRun(
    rootRunId: string,
    unsafeAtStart: ReadonlySet<string>,
    isCurrent: () => boolean,
  ): Promise<void> {
    const result = await this.current.advance(rootRunId);
    if (!isCurrent() || !waiting(result)) return;
    if (this.stale(result)) {
      this.appendSupersededState(result);
      return;
    }
    let unsafe = false;
    for (const effect of result.effects) {
      if (effect.status !== "requested") continue;
      if (effect.kind === "sleep") {
        this.scheduleSleep(rootRunId, effect, result.run.sessionid);
        continue;
      }
      if (effect.kind === "breakpoint") continue;
      if (!unsafeAtStart.has(effect.id)) continue;
      if (effect.dispatchingat !== null && effect.dispatchedat === null) {
        unsafe = true;
        const reason = `hidden-turn scheduling outcome is unknown for effect ${effect.id}`;
        await this.current.commitEffect({
          rootrunid: rootRunId,
          runid: effect.runid,
          effectid: effect.id,
          fence: effect.fence,
          inputhash: effect.inputhash,
          status: "uncertain",
          error: { message: reason },
        });
        if (!isCurrent()) return;
        const current = this.store.getRun(rootRunId);
        const blocked =
          current?.status === "blocked"
            ? current
            : this.store.transitionRun(rootRunId, "blocked", null, reason);
        this.recordStatus(blocked);
        continue;
      }
      if (effect.dispatchedat === null) continue;
      unsafe = true;
      await this.current.postEffect({
        rootrunid: rootRunId,
        runid: effect.runid,
        effectid: effect.id,
        fence: effect.fence,
        inputhash: effect.inputhash,
        status: "uncertain",
        error: { message: "session restarted after effect dispatch" },
      });
      if (!isCurrent()) return;
    }
    const recovered = this.store.getRun(rootRunId);
    if (!unsafe && recovered && recovered.status !== "blocked" && !isTerminal(recovered.status)) {
      this.schedule(result);
    }
    if (recovered) this.recordStatus(recovered);
  }

  /** Rejects new work, stops every timer and the session stop, drains accepted work, closes the store. */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.releaseStop?.();
    this.releaseStop = undefined;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    for (const entry of this.sleepTimers.values()) clearTimeout(entry.timer);
    this.sleepTimers.clear();
    await this.operations;
    this.store.close();
  }
}

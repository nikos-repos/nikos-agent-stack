// The omnipotence store: runs, sessions, effects, hook deliveries, profiles and blueprints in one
// SQLite file. This layer holds every write that appends events: each commits its rows and their
// hash-chained events in one transaction, and every effect write is fenced by the run's fence.
import { randomUUID } from "node:crypto";
import type {
  CreateRunInput,
  CreateStore,
  DispatchClaim,
  DoctorReport,
  EffectPost,
  EffectRecord,
  EffectRequest,
  EffectStatus,
  EventRecord,
  HookDeliveryInput,
  HookDeliveryRecord,
  JsonValue,
  RepairResult,
  RunRecord,
  RunStatus,
  Store,
  UncertainResolution,
} from "../contract.ts";
import { OmnipotenceError } from "../errors.ts";
import {
  assertEffectKey,
  assertProcessId,
  assertVersion,
  emptyProfile,
  isTerminal,
  jsonValueOf,
  stableJson,
} from "../schema.ts";
import {
  appendEvent,
  doctor,
  hookDeliveryKey,
  leaseIsLive,
  listHookDeliveries,
  repair,
} from "./integrity.ts";
import { StoreRegistry } from "./registry.ts";
import { assertKind, assertMode, assertStatus, now, sha256, transact } from "./schema.ts";

const transitions: Record<RunStatus, readonly RunStatus[]> = {
  created: [
    "running",
    "waiting_effect",
    "waiting_for_user",
    "blocked",
    "completed",
    "failed",
    "halted",
  ],
  running: ["waiting_effect", "waiting_for_user", "blocked", "completed", "failed", "halted"],
  waiting_effect: ["running", "waiting_for_user", "blocked", "completed", "failed", "halted"],
  waiting_for_user: ["running", "waiting_effect", "blocked", "failed", "halted"],
  blocked: ["running", "failed", "halted"],
  completed: [],
  failed: [],
  halted: [],
};

// what a checked effect write would store: the fenced run and effect and the validated result.
interface EffectWrite {
  run: RunRecord;
  effect: EffectRecord;
  value: JsonValue | null;
  error: JsonValue | null;
}

function assertTransition(run: RunRecord, status: RunStatus): void {
  if (run.status !== status && !transitions[run.status].includes(status)) {
    const message = `illegal run transition ${run.status} -> ${status}`;
    throw new OmnipotenceError("illegal_transition", message, { runId: run.id });
  }
}

class OrchestrationStore extends StoreRegistry implements Store {
  constructor(path: string, readonly: boolean) {
    super(path, readonly, appendEvent);
  }

  createRun(input: CreateRunInput): RunRecord {
    assertProcessId(input.processid);
    assertVersion(input.processversion, "run.processversion");
    assertMode(input.mode);
    if (!Number.isInteger(input.maxturns) || input.maxturns < 1 || input.maxturns > 10_000) {
      throw new TypeError("run.maxturns: expected integer from 1 to 10000");
    }
    const blueprintName = input.blueprintname ?? null;
    const blueprintVersion = input.blueprintversion ?? null;
    if ((blueprintName === null) !== (blueprintVersion === null)) {
      throw new TypeError("run blueprint name and version must be provided together");
    }
    if (blueprintName && blueprintVersion) {
      assertProcessId(blueprintName);
      assertVersion(blueprintVersion, "run.blueprintversion");
    }
    const runInput = jsonValueOf(input.input, "run.input");
    const profile = jsonValueOf(input.profile ?? emptyProfile(), "run.profile");
    for (const [path, version] of [
      ["run.userprofileversion", input.userprofileversion],
      ["run.projectprofileversion", input.projectprofileversion],
    ] as const) {
      if (
        version !== undefined &&
        version !== null &&
        (!Number.isInteger(version) || version < 1)
      ) {
        throw new TypeError(`${path}: expected positive integer`);
      }
    }
    return transact(this.data, () => {
      const occupied = input.sessionid ? this.getSessionRun(input.sessionid) : null;
      if (input.sessionid && occupied) {
        if (occupied.id !== input.detachrunid) {
          const message = `session ${input.sessionid} already has active run`;
          throw new OmnipotenceError("session_occupied", message, { runId: occupied.id });
        }
        this.detachInside(input.sessionid, occupied);
      }
      const id = input.runid ?? randomUUID();
      if (this.getRun(id)) throw new Error(`run ${id} already exists`);
      const createdat = now();
      this.data
        .query(
          `insert into runs(
					id, session_id, process_id, process_version, process_hash,
					blueprint_name, blueprint_version,
					profile_json, user_profile_version, project_profile_version,
					mode, status, input_json, output_json, blocked_reason,
					max_turns, turns, fence, lease_owner, lease_epoch, lease_expires_at,
					created_at, updated_at
				) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, null, null, ?, 0, 1, null, 0, null, ?, ?)`,
        )
        .run(
          id,
          input.sessionid,
          input.processid,
          input.processversion,
          input.processhash,
          blueprintName,
          blueprintVersion,
          stableJson(profile),
          input.userprofileversion ?? null,
          input.projectprofileversion ?? null,
          input.mode,
          stableJson(runInput),
          input.maxturns,
          createdat,
          createdat,
        );
      const run = this.requiredRun(id);
      appendEvent(this.data, id, "run_created", jsonValueOf(run));
      if (input.sessionid) {
        this.data
          .query("insert into sessions(session_id, run_id) values (?, ?)")
          .run(input.sessionid, id);
        appendEvent(this.data, id, "session_bound", { sessionid: input.sessionid, runid: id });
      }
      return run;
    });
  }

  // moves a run and its requested effects to `fence`, clearing dispatch marks, so a result posted
  // under the old fence is refused.
  private moveFence(runId: string, fence: number, updatedat: string): void {
    this.data
      .query("update runs set fence = ?, updated_at = ? where id = ?")
      .run(fence, updatedat, runId);
    this.data
      .query(
        "update effects set fence = ?, dispatched_at = null, dispatching_at = null, updated_at = ? where run_id = ? and status = 'requested'",
      )
      .run(fence, updatedat, runId);
  }

  // refences the whole ownership tree before a session move; refused while its root is leased or
  // any owned run has an uncertain or dispatched effect.
  private refenceInside(run: RunRecord): RunRecord {
    const ownership = this.strictOwnership(run.id);
    const rootRunId = ownership.rootRunId;
    if (leaseIsLive(this.requiredRun(rootRunId))) {
      const message = `run ${rootRunId} is leased by another engine`;
      throw new OmnipotenceError("run_leased", message, { runId: rootRunId });
    }
    const ownedRuns = ownership.runIds.map((runId) => this.requiredRun(runId));
    const pending = new Map<string, EffectRecord[]>();
    for (const ownedRun of ownedRuns) {
      const effects = this.listEffects(ownedRun.id);
      const uncertain = effects.find((effect) => effect.status === "uncertain");
      if (uncertain) {
        const message = `run ${ownedRun.id} has uncertain effect ${uncertain.id}; resolve it before session ownership changes`;
        throw new OmnipotenceError("effect_uncertain", message, { runId: ownedRun.id });
      }
      const requested = effects.filter((effect) => effect.status === "requested");
      const dispatched = requested.find(
        (effect) => effect.dispatchedat !== null || effect.dispatchingat !== null,
      );
      if (dispatched) {
        throw new Error(
          `run ${ownedRun.id} has dispatched effect ${dispatched.id}; resolve it before session ownership changes`,
        );
      }
      pending.set(ownedRun.id, requested);
    }
    const updatedat = now();
    for (const ownedRun of ownedRuns) {
      this.moveFence(ownedRun.id, ownedRun.fence + 1, updatedat);
      for (const effect of pending.get(ownedRun.id) ?? []) {
        this.effectEvent(ownedRun.id, effect.id, "effect_refenced");
      }
      const refenced = this.requiredRun(ownedRun.id);
      appendEvent(this.data, ownedRun.id, "run_status", jsonValueOf(refenced));
    }
    return this.requiredRun(run.id);
  }

  // clears a session binding a run gave up and records it on that run's chain.
  private releaseSession(sessionId: string, runId: string): void {
    this.data.query("delete from sessions where session_id = ?").run(sessionId);
    appendEvent(this.data, runId, "session_unbound", { sessionid: sessionId, runid: runId });
  }

  bindSession(sessionId: string, runId: string, force = false): RunRecord {
    if (sessionId.length === 0) throw new TypeError("session id is required");
    return transact(this.data, () => {
      let run = this.requiredRun(runId);
      if (isTerminal(run.status)) {
        throw new OmnipotenceError("run_terminal", `run ${runId} is terminal`, { runId });
      }
      const occupied = this.getSessionRun(sessionId);
      if (occupied && occupied.id !== runId && !force) {
        const message = `session ${sessionId} already has active run ${occupied.id}`;
        throw new OmnipotenceError("session_occupied", message, { runId: occupied.id });
      }
      if (occupied && occupied.id !== runId) {
        const fenced = this.refenceInside(occupied);
        this.data
          .query("update runs set session_id = null, updated_at = ? where id = ?")
          .run(now(), fenced.id);
        this.data.query("delete from sessions where session_id = ?").run(sessionId);
        // transitionInside already appends the run_status projection for the halt.
        this.transitionInside(
          this.requiredRun(fenced.id),
          "halted",
          null,
          `detached from session ${sessionId} in favour of run ${runId}`,
        );
        appendEvent(this.data, fenced.id, "session_unbound", {
          sessionid: sessionId,
          runid: fenced.id,
        });
      }
      if (run.sessionid && run.sessionid !== sessionId) this.releaseSession(run.sessionid, run.id);
      if (run.sessionid !== sessionId) run = this.refenceInside(run);
      this.data.query("delete from sessions where run_id = ?").run(runId);
      this.data
        .query("insert or replace into sessions(session_id, run_id) values (?, ?)")
        .run(sessionId, runId);
      this.data
        .query("update runs set session_id = ?, updated_at = ? where id = ?")
        .run(sessionId, now(), runId);
      const bound = this.requiredRun(runId);
      appendEvent(this.data, runId, "run_status", jsonValueOf(bound));
      appendEvent(this.data, runId, "session_bound", { sessionid: sessionId, runid: runId });
      return bound;
    });
  }

  // refences a session's run and leaves it stored without a session, its status unchanged.
  private detachInside(sessionId: string, bound: RunRecord): RunRecord {
    const run = this.refenceInside(bound);
    this.data.query("delete from sessions where session_id = ?").run(sessionId);
    this.data
      .query("update runs set session_id = null, updated_at = ? where id = ?")
      .run(now(), run.id);
    const detached = this.requiredRun(run.id);
    appendEvent(this.data, run.id, "run_status", jsonValueOf(detached));
    appendEvent(this.data, run.id, "session_unbound", { sessionid: sessionId, runid: run.id });
    return detached;
  }

  unbindSession(sessionId: string): RunRecord | null {
    return transact(this.data, () => {
      const bound = this.getSessionRun(sessionId);
      return bound ? this.detachInside(sessionId, bound) : null;
    });
  }

  recordEvent(runId: string, type: string, payload: JsonValue): EventRecord {
    if (!/^[a-z][a-z0-9_]*$/.test(type))
      throw new TypeError("event.type: expected lowercase identifier");
    const value = jsonValueOf(payload, "event.payload");
    return transact(this.data, () => {
      this.requiredRun(runId);
      return appendEvent(this.data, runId, type, value);
    });
  }

  // reads back an effect a write just changed and records it on the run's event chain.
  private effectEvent(runId: string, effectId: string, type: string): EffectRecord {
    const effect = this.getEffect(runId, effectId);
    if (!effect) throw new Error(`effect ${effectId} disappeared`);
    appendEvent(this.data, runId, type, jsonValueOf(effect));
    return effect;
  }

  requestEffect(runId: string, request: EffectRequest): EffectRecord {
    assertEffectKey(request.key);
    assertKind(request.kind);
    const input = jsonValueOf(request.input, "effect.input");
    const inputJson = stableJson(input);
    const inputhash = sha256(inputJson);
    return transact(this.data, () => {
      const run = this.requiredRun(runId);
      if (isTerminal(run.status)) {
        throw new OmnipotenceError("run_terminal", `run ${runId} is terminal`, { runId });
      }
      const existing = this.getEffectByKey(runId, request.key);
      if (existing) {
        if (existing.kind !== request.kind || existing.inputhash !== inputhash) {
          throw new Error(`effect ${request.key} input changed during replay`);
        }
        return existing;
      }
      const id = randomUUID();
      const createdat = now();
      this.data
        .query(
          `insert into effects(
					id, run_id, effect_key, kind, input_json, input_hash, status, fence,
					value_json, error_json, dispatched_at, dispatching_at, created_at, updated_at
				) values (?, ?, ?, ?, ?, ?, 'requested', ?, null, null, null, null, ?, ?)`,
        )
        .run(
          id,
          runId,
          request.key,
          request.kind,
          inputJson,
          inputhash,
          run.fence,
          createdat,
          createdat,
        );
      const effect = this.getEffect(runId, id);
      if (!effect) throw new Error(`effect ${id} was not stored`);
      appendEvent(this.data, runId, "effect_requested", jsonValueOf(effect));
      this.transitionInside(
        run,
        request.kind === "breakpoint" ? "waiting_for_user" : "waiting_effect",
      );
      return effect;
    });
  }

  // the one guard every effect write passes: the caller's fence must still own both the run and
  // the effect, and when it names an input hash, that hash must be the one committed.
  private fencedEffect(
    runId: string,
    effectId: string,
    fence: number,
    inputhash?: string,
  ): { run: RunRecord; effect: EffectRecord } {
    const run = this.requiredRun(runId);
    if (run.fence !== fence) {
      const message = `stale fence ${fence}; current fence is ${run.fence}`;
      throw new OmnipotenceError("stale_fence", message, { runId });
    }
    const effect = this.getEffect(runId, effectId);
    if (!effect) throw new Error(`effect ${effectId} does not exist`);
    if (effect.fence !== fence) {
      const message = `stale effect fence ${effect.fence}; current fence is ${fence}`;
      throw new OmnipotenceError("stale_fence", message, { runId });
    }
    if (inputhash !== undefined && effect.inputhash !== inputhash) {
      const message = `effect ${effect.id} input hash mismatch`;
      throw new OmnipotenceError("input_hash_mismatch", message, { runId });
    }
    return { run, effect };
  }

  // the dispatch steps act only on a pending effect under the caller's fence.
  private pendingEffect(runId: string, effectId: string, fence: number): EffectRecord {
    const { effect } = this.fencedEffect(runId, effectId, fence);
    if (effect.status !== "requested") throw new Error(`effect ${effectId} is not pending`);
    return effect;
  }

  claimEffectDispatching(
    runId: string,
    effectId: string,
    fence: number,
    rootRunId: string,
  ): DispatchClaim {
    return transact(this.data, () => {
      const effect = this.pendingEffect(runId, effectId, fence);
      // blocking moves no fence, so the caller's older snapshot can still name an effect of a blocked run.
      const blocked = this.requiredRun(rootRunId).status === "blocked";
      if (blocked || effect.dispatchedat || effect.dispatchingat) return { effect, claimed: false };
      const dispatchingat = now();
      this.data
        .query("update effects set dispatching_at = ?, updated_at = ? where id = ?")
        .run(dispatchingat, dispatchingat, effectId);
      const dispatching = this.effectEvent(runId, effectId, "effect_dispatch_started");
      return { effect: dispatching, claimed: true };
    });
  }

  markEffectDispatched(runId: string, effectId: string, fence: number): EffectRecord {
    return transact(this.data, () => {
      const effect = this.pendingEffect(runId, effectId, fence);
      if (effect.dispatchedat) return effect;
      if (!effect.dispatchingat) throw new Error(`effect ${effectId} has no dispatch intent`);
      const dispatchedat = now();
      this.data
        .query(
          "update effects set dispatched_at = ?, dispatching_at = null, updated_at = ? where id = ?",
        )
        .run(dispatchedat, dispatchedat, effectId);
      return this.effectEvent(runId, effectId, "effect_dispatched");
    });
  }

  revertEffectDispatch(runId: string, effectId: string, fence: number): EffectRecord {
    return transact(this.data, () => {
      const effect = this.pendingEffect(runId, effectId, fence);
      if (effect.dispatchedat === null && effect.dispatchingat === null) return effect;
      this.data
        .query(
          "update effects set dispatched_at = null, dispatching_at = null, updated_at = ? where id = ?",
        )
        .run(now(), effectId);
      return this.effectEvent(runId, effectId, "effect_dispatch_rejected");
    });
  }

  // every check postEffect makes before it writes; `repeat` marks a result equal to the stored one.
  private postedEffect(post: EffectPost): EffectWrite & { status: EffectStatus; repeat: boolean } {
    const { run, effect } = this.fencedEffect(
      post.runid,
      post.effectid,
      post.fence,
      post.inputhash,
    );
    const status: EffectStatus =
      post.status === "ok"
        ? "resolved_ok"
        : post.status === "error"
          ? "resolved_error"
          : post.status;
    const value = post.value === undefined ? null : jsonValueOf(post.value, "effect.value");
    const error = post.error === undefined ? null : jsonValueOf(post.error, "effect.error");
    const write = { run, effect, status, value, error };
    const same =
      stableJson(effect.value) === stableJson(value) &&
      stableJson(effect.error) === stableJson(error);
    if (effect.status === "uncertain") {
      if (status === "uncertain" && same) return { ...write, repeat: true };
      const message = `effect ${effect.id} is uncertain; use explicit recovery`;
      throw new OmnipotenceError("effect_uncertain", message, { runId: run.id });
    }
    if (effect.status !== "requested") {
      if (effect.status === status && same) return { ...write, repeat: true };
      const message = `effect ${effect.id} already has a conflicting result`;
      throw new OmnipotenceError("effect_conflict", message, { runId: run.id });
    }
    assertTransition(run, status === "uncertain" ? "blocked" : "running");
    return { ...write, repeat: false };
  }

  checkEffectPost(post: EffectPost): EffectRecord {
    return transact(this.data, () => this.postedEffect(post).effect, true);
  }

  postEffect(post: EffectPost): EffectRecord {
    return transact(this.data, () => {
      const { run, effect, status, value, error, repeat } = this.postedEffect(post);
      if (repeat) return effect;
      const resolved = this.settleEffect(effect, status, value, error, "effect_resolved");
      if (status === "uncertain") {
        this.transitionInside(run, "blocked", null, `effect ${effect.id} outcome is uncertain`);
      } else {
        this.transitionInside(run, "running");
      }
      return resolved;
    });
  }

  private settleEffect(
    effect: EffectRecord,
    status: EffectStatus,
    value: JsonValue | null,
    error: JsonValue | null,
    type: string,
  ): EffectRecord {
    this.data
      .query(
        "update effects set status = ?, value_json = ?, error_json = ?, updated_at = ? where id = ?",
      )
      .run(
        status,
        value === null ? null : stableJson(value),
        error === null ? null : stableJson(error),
        now(),
        effect.id,
      );
    return this.effectEvent(effect.runid, effect.id, type);
  }

  // every check resolveUncertain makes before it writes.
  private uncertainEffect(resolution: UncertainResolution): EffectWrite {
    const { run, effect } = this.fencedEffect(
      resolution.runid,
      resolution.effectid,
      resolution.fence,
      resolution.inputhash,
    );
    if (effect.status !== "uncertain") {
      const message = `effect ${effect.id} is not uncertain`;
      throw new OmnipotenceError("effect_not_uncertain", message, { runId: run.id });
    }
    const settles = resolution.decision !== "retry";
    const value =
      settles && resolution.value !== undefined
        ? jsonValueOf(resolution.value, "effect.value")
        : null;
    const error =
      settles && resolution.error !== undefined
        ? jsonValueOf(resolution.error, "effect.error")
        : null;
    assertTransition(run, "running");
    return { run, effect, value, error };
  }

  checkUncertainResolution(resolution: UncertainResolution): EffectRecord {
    return transact(
      this.data,
      () => {
        const { run, effect } = this.uncertainEffect(resolution);
        if (resolution.decision === "retry") this.listEffects(run.id);
        return effect;
      },
      true,
    );
  }

  resolveUncertain(resolution: UncertainResolution): EffectRecord {
    return transact(this.data, () => {
      const { run, effect, value, error } = this.uncertainEffect(resolution);
      if (resolution.decision !== "retry") {
        const status = resolution.decision === "confirm" ? "resolved_ok" : "resolved_error";
        const recovered = this.settleEffect(effect, status, value, error, "effect_recovered");
        this.transitionInside(run, "running");
        return recovered;
      }
      const fence = run.fence + 1;
      const updatedat = now();
      const siblings = this.listEffects(run.id).filter((entry) => entry.status === "requested");
      this.moveFence(run.id, fence, updatedat);
      this.data
        .query(
          "update effects set status = 'requested', fence = ?, value_json = null, error_json = null, dispatched_at = null, dispatching_at = null, updated_at = ? where id = ?",
        )
        .run(fence, updatedat, effect.id);
      for (const sibling of siblings) this.effectEvent(run.id, sibling.id, "effect_refenced");
      const retried = this.effectEvent(run.id, effect.id, "effect_retried");
      this.transitionInside(this.requiredRun(run.id), "running");
      this.transitionInside(this.requiredRun(run.id), "waiting_effect");
      return retried;
    });
  }

  listHookDeliveries(runId: string, effectId?: string): HookDeliveryRecord[] {
    return listHookDeliveries(this.data, [runId]).filter(
      (delivery) => effectId === undefined || delivery.effectid === effectId,
    );
  }

  pendingHookDeliveries(runIds: readonly string[]): HookDeliveryRecord[] {
    return listHookDeliveries(this.data, runIds).filter((delivery) => delivery.state === "pending");
  }

  private findHookDelivery(delivery: HookDeliveryInput): HookDeliveryRecord | null {
    const key = hookDeliveryKey(delivery);
    return (
      listHookDeliveries(this.data, [delivery.runid]).find(
        (entry) => hookDeliveryKey(entry) === key,
      ) ?? null
    );
  }

  recordHookDelivery(input: HookDeliveryInput): HookDeliveryRecord {
    if (input.phase !== "effect_resolved")
      throw new TypeError("hook delivery phase must be effect_resolved");
    const value = jsonValueOf(input.input, "hook delivery input");
    return transact(this.data, () => {
      this.requiredRun(input.runid);
      const existing = this.findHookDelivery(input);
      if (existing) {
        if (existing.status !== input.status || stableJson(existing.input) !== stableJson(value)) {
          throw new Error(
            `hook delivery ${input.effectid}/${input.hookid} input changed during replay`,
          );
        }
        return existing;
      }
      const delivery: HookDeliveryRecord = {
        ...input,
        input: value,
        state: "pending",
        error: null,
      };
      appendEvent(this.data, input.runid, "hook_delivery_pending", jsonValueOf(delivery));
      return delivery;
    });
  }

  failHookDelivery(delivery: HookDeliveryRecord, message: string): HookDeliveryRecord {
    return this.advanceHookDelivery(delivery, "hook_delivery_failed", "pending", message);
  }

  completeHookDelivery(delivery: HookDeliveryRecord): HookDeliveryRecord {
    return this.advanceHookDelivery(delivery, "hook_delivery_completed", "completed", null);
  }

  // a completed delivery is final: failing or completing it again returns it unchanged.
  private advanceHookDelivery(
    delivery: HookDeliveryRecord,
    type: string,
    state: HookDeliveryRecord["state"],
    error: string | null,
  ): HookDeliveryRecord {
    return transact(this.data, () => {
      const current = this.findHookDelivery(delivery);
      if (!current)
        throw new Error(`hook delivery ${delivery.effectid}/${delivery.hookid} does not exist`);
      if (current.state === "completed") return current;
      const advanced = { ...current, state, error };
      appendEvent(this.data, current.runid, type, jsonValueOf(advanced));
      return advanced;
    });
  }

  claimRun(runId: string, owner: string, ttlMs = 300_000): number {
    if (owner.length === 0) throw new TypeError("run lease owner is required");
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000) {
      throw new TypeError("run lease ttl must be an integer from 1 to 3600000");
    }
    return transact(this.data, () => {
      const run = this.requiredRun(runId);
      const current = Date.now();
      if (run.leaseowner !== owner && leaseIsLive(run, current)) {
        const message = `run ${runId} is leased by another engine`;
        throw new OmnipotenceError("run_leased", message, { runId });
      }
      this.data
        .query(
          `update runs
					set lease_owner = ?, lease_epoch = lease_epoch + 1, lease_expires_at = ?
					where id = ?`,
        )
        .run(owner, current + ttlMs, runId);
      const leaseepoch = this.requiredRun(runId).leaseepoch;
      appendEvent(this.data, runId, "lease_claimed", { runid: runId, leaseepoch });
      return leaseepoch;
    });
  }

  releaseRun(runId: string, owner: string, epoch: number): boolean {
    return transact(this.data, () => {
      const result = this.data
        .query(
          `update runs
					set lease_owner = null, lease_expires_at = null
					where id = ? and lease_owner = ? and lease_epoch = ?`,
        )
        .run(runId, owner, epoch);
      return result.changes > 0;
    });
  }

  bumpFence(runId: string): number {
    return transact(this.data, () => {
      const fence = this.requiredRun(runId).fence + 1;
      this.data
        .query("update runs set fence = ?, updated_at = ? where id = ?")
        .run(fence, now(), runId);
      appendEvent(this.data, runId, "run_status", jsonValueOf(this.requiredRun(runId)));
      return fence;
    });
  }

  extendTurnBudget(runId: string, additional: number): RunRecord {
    if (!Number.isInteger(additional) || additional < 1 || additional > 10_000) {
      throw new TypeError("run.additionalturns: expected integer from 1 to 10000");
    }
    return transact(this.data, () => {
      const maxturns = this.requiredRun(runId).maxturns + additional;
      this.data
        .query("update runs set max_turns = ?, updated_at = ? where id = ?")
        .run(maxturns, now(), runId);
      const updated = this.requiredRun(runId);
      appendEvent(this.data, runId, "run_status", jsonValueOf(updated));
      return updated;
    });
  }

  transitionRun(
    runId: string,
    status: RunStatus,
    output: JsonValue | null = null,
    reason: string | null = null,
  ): RunRecord {
    return transact(this.data, () =>
      this.transitionInside(this.requiredRun(runId), status, output, reason),
    );
  }

  private transitionInside(
    run: RunRecord,
    status: RunStatus,
    output: JsonValue | null = null,
    reason: string | null = null,
  ): RunRecord {
    assertStatus(status);
    assertTransition(run, status);
    const normalizedOutput = output === null ? null : jsonValueOf(output, "run.output");
    const turns = status === "running" && run.status !== "running" ? run.turns + 1 : run.turns;
    const kept = run.output === null ? null : stableJson(run.output);
    this.data
      .query(
        "update runs set status = ?, output_json = ?, blocked_reason = ?, turns = ?, updated_at = ? where id = ?",
      )
      .run(
        status,
        normalizedOutput === null ? kept : stableJson(normalizedOutput),
        reason,
        turns,
        now(),
        run.id,
      );
    const updated = this.requiredRun(run.id);
    appendEvent(this.data, run.id, "run_status", jsonValueOf(updated));
    if (isTerminal(status) && run.sessionid) this.releaseSession(run.sessionid, run.id);
    return updated;
  }

  doctor(): DoctorReport {
    return doctor(this.data);
  }

  repair(): RepairResult {
    return repair(this.data, this.path);
  }
}

/** `readonly` opens an existing database without creating, publishing or migrating it. */
export const createStore: CreateStore = ({ path, readonly = false }) =>
  new OrchestrationStore(path, readonly);

// The event log behind every projection: each run's SHA-256 hash chain, the hook deliveries folded
// from it, lease liveness, and the doctor and repair that compare and rebuild runs, effects,
// sessions and profiles against it.
import type { Database } from "bun:sqlite";
import type {
  DoctorReport,
  EventRecord,
  HookDeliveryRecord,
  JsonValue,
  RepairResult,
  RunRecord,
} from "../contract.ts";
import { errorMessage, OmnipotenceError } from "../errors.ts";
import {
  isTerminal,
  numberField,
  objectRecord,
  parseJson,
  stableJson,
  stringField,
} from "../schema.ts";
import {
  assertEffectStatus,
  assertKind,
  assertMode,
  assertStatus,
  currentSchema,
  now,
  schemaVersion,
  sha256,
  transact,
} from "./schema.ts";
import type { EffectRow, EventRow, ProfileRow, RunRow } from "./schema.ts";

type HookDeliveryIdentity = Pick<
  HookDeliveryRecord,
  "runid" | "effectid" | "hookid" | "hookversion" | "blueprintname" | "blueprintversion"
>;

type ProjectionRecord = Record<string, unknown>;

interface EventReplay {
  issues: string[];
  runs: Map<string, ProjectionRecord>;
  effects: Map<string, ProjectionRecord>;
  leaseEpochs: Map<string, number>;
  lastId: number;
}

const isRunProjectionEvent = (type: string): boolean =>
  type === "run_created" || type === "run_status";

const runProjectionFields = [
  "id",
  "sessionid",
  "processid",
  "processversion",
  "processhash",
  "blueprintname",
  "blueprintversion",
  "profile",
  "userprofileversion",
  "projectprofileversion",
  "mode",
  "status",
  "input",
  "output",
  "blockedreason",
  "maxturns",
  "turns",
  "fence",
  "createdat",
  "updatedat",
] as const;

// Run snapshots include lease data, but only lease_claimed events determine the durable epoch.
const runEventFields = [
  ...runProjectionFields,
  "leaseowner",
  "leaseepoch",
  "leaseexpiresat",
] as const;

const effectProjectionFields = [
  "id",
  "runid",
  "key",
  "kind",
  "input",
  "inputhash",
  "status",
  "fence",
  "value",
  "error",
  "dispatchingat",
  "dispatchedat",
  "createdat",
  "updatedat",
] as const;

function leaseOwnerAlive(owner: string): boolean {
  const separator = owner.indexOf(":");
  if (separator < 1) return false;
  const pid = Number(owner.slice(0, separator));
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
  }
}

// Keep session transfer, repair and claims aligned: expiry alone cannot evict a live engine.
export function leaseIsLive(
  run: Pick<RunRecord, "leaseowner" | "leaseexpiresat">,
  current = Date.now(),
): boolean {
  return (
    run.leaseowner !== null &&
    (run.leaseexpiresat === null || run.leaseexpiresat > current || leaseOwnerAlive(run.leaseowner))
  );
}

/** Appends one event to its run's chain, hashing run, sequence, type, payload and previous hash. */
export function appendEvent(
  data: Database,
  runId: string,
  type: string,
  payload: JsonValue,
): EventRecord {
  const previous = data
    .query(
      "select id, run_id, seq, type, payload_json, previous_hash, hash, created_at from events where run_id = ? order by seq desc limit 1",
    )
    .get(runId) as EventRow | null;
  const seq = (previous?.seq ?? 0) + 1;
  const previoushash = previous?.hash ?? null;
  const payloadJson = stableJson(payload);
  const createdat = now();
  const hash = sha256(`${runId}\n${seq}\n${type}\n${payloadJson}\n${previoushash ?? ""}`);
  data
    .query(
      "insert into events(run_id, seq, type, payload_json, previous_hash, hash, created_at) values (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(runId, seq, type, payloadJson, previoushash, hash, createdat);
  const idRow = data.query("select last_insert_rowid() as id").get() as { id: number };
  return { id: idRow.id, runid: runId, seq, type, payload, previoushash, hash, createdat };
}

export function hookDeliveryKey(delivery: HookDeliveryIdentity): string {
  return [
    delivery.runid,
    delivery.effectid,
    delivery.hookid,
    delivery.hookversion,
    delivery.blueprintname ?? "",
    delivery.blueprintversion ?? "",
  ].join("\u0000");
}

function parseHookDelivery(row: EventRow): HookDeliveryRecord {
  const payload = objectRecord(
    parseJson(row.payload_json, `event ${row.run_id}/${row.seq}`),
    "event payload",
  );
  const phase = stringField(payload, "phase", "event payload");
  if (phase !== "effect_resolved")
    throw new Error(`event payload.phase: unsupported hook phase ${phase}`);
  const status = stringField(payload, "status", "event payload");
  assertEffectStatus(status);
  if (!Object.hasOwn(payload, "input")) throw new Error("event payload.input: expected value");
  const blueprintname =
    payload.blueprintname === null ? null : stringField(payload, "blueprintname", "event payload");
  const blueprintversion =
    payload.blueprintversion === null
      ? null
      : stringField(payload, "blueprintversion", "event payload");
  const rawError = payload.error;
  const error =
    rawError === undefined || rawError === null
      ? null
      : stringField(payload, "error", "event payload");
  return {
    runid: stringField(payload, "runid", "event payload"),
    rootrunid: stringField(payload, "rootrunid", "event payload"),
    effectid: stringField(payload, "effectid", "event payload"),
    phase,
    hookid: stringField(payload, "hookid", "event payload"),
    hookversion: stringField(payload, "hookversion", "event payload"),
    blueprintname,
    blueprintversion,
    status,
    input: payload.input,
    state: row.type === "hook_delivery_completed" ? "completed" : "pending",
    error,
  };
}

/** The latest state of each hook delivery recorded on `runIds`, in order of first appearance. */
export function listHookDeliveries(
  data: Database,
  runIds: readonly string[],
): HookDeliveryRecord[] {
  if (runIds.length === 0) return [];
  using rows = data.prepare<EventRow, string[]>(
    `select id, run_id, seq, type, payload_json, previous_hash, hash, created_at from events where run_id in (${runIds.map(() => "?").join(",")}) and type in ('hook_delivery_pending', 'hook_delivery_failed', 'hook_delivery_completed') order by id`,
  );
  const latest = new Map<string, HookDeliveryRecord>();
  for (const row of rows.iterate(...runIds)) {
    const delivery = parseHookDelivery(row);
    latest.set(hookDeliveryKey(delivery), delivery);
  }
  return [...latest.values()];
}

function projectionJson(
  value: string | null,
  path: string,
  issues: string[],
): JsonValue | undefined {
  try {
    return value === null ? null : parseJson(value, path);
  } catch {
    issues.push(`${path}: invalid json`);
    return undefined;
  }
}

function runProjection(row: RunRow, issues: string[]): ProjectionRecord {
  return {
    id: row.id,
    sessionid: row.session_id,
    processid: row.process_id,
    processversion: row.process_version,
    processhash: row.process_hash,
    blueprintname: row.blueprint_name,
    blueprintversion: row.blueprint_version,
    profile: projectionJson(row.profile_json, `run ${row.id} projection profile_json`, issues),
    userprofileversion: row.user_profile_version,
    projectprofileversion: row.project_profile_version,
    mode: row.mode,
    status: row.status,
    input: projectionJson(row.input_json, `run ${row.id} projection input_json`, issues),
    output: projectionJson(row.output_json, `run ${row.id} projection output_json`, issues),
    blockedreason: row.blocked_reason,
    maxturns: row.max_turns,
    turns: row.turns,
    fence: row.fence,
    createdat: row.created_at,
    updatedat: row.updated_at,
  };
}

function effectProjection(row: EffectRow, issues: string[]): ProjectionRecord {
  return {
    id: row.id,
    runid: row.run_id,
    key: row.effect_key,
    kind: row.kind,
    input: projectionJson(row.input_json, `effect ${row.id} projection input_json`, issues),
    inputhash: row.input_hash,
    status: row.status,
    fence: row.fence,
    value: projectionJson(row.value_json, `effect ${row.id} projection value_json`, issues),
    error: projectionJson(row.error_json, `effect ${row.id} projection error_json`, issues),
    dispatchingat: row.dispatching_at,
    dispatchedat: row.dispatched_at,
    createdat: row.created_at,
    updatedat: row.updated_at,
  };
}

function hasProjectionFields(
  payload: Record<string, JsonValue>,
  fields: readonly string[],
  path: string,
  issues: string[],
): boolean {
  const before = issues.length;
  for (const field of fields) {
    if (!Object.hasOwn(payload, field)) issues.push(`${path} missing field ${field}`);
  }
  return issues.length === before;
}

function sameProjectionValue(left: unknown, right: unknown): boolean {
  if (
    (left !== null && typeof left === "object") ||
    (right !== null && typeof right === "object")
  ) {
    return stableJson(left) === stableJson(right);
  }
  return left === right;
}

function projectionDisplay(value: unknown): string {
  if (typeof value === "string") return value;
  return stableJson(value);
}

function compareProjection(
  kind: "run" | "effect",
  id: string,
  actual: ProjectionRecord,
  expected: ProjectionRecord,
  fields: readonly string[],
  issues: string[],
): void {
  for (const field of fields) {
    const actualValue = actual[field];
    if (actualValue === undefined) continue; // malformed JSON was already reported
    const expectedValue = expected[field];
    if (sameProjectionValue(actualValue, expectedValue)) continue;
    issues.push(
      `${kind} ${id} projection ${field} ${projectionDisplay(actualValue)} does not match ${projectionDisplay(expectedValue)}`,
    );
  }
}

/**
 * The one fold over the event log. doctor compares its projections against the tables;
 * repair refuses to rebuild while any event-level issue stands.
 *
 * @cc [label:ceiling] store-uncached-iteration
 * Every iterated query runs on its own `prepare`d statement disposed with `using`, never on one from
 * `Database.query`'s cache: an iteration that stops early leaves a cached statement's cursor mid-result,
 * and the next `iterate()` of that cached statement resumes there instead of at the first row.
 * until: bun:sqlite resets a statement when its iterator returns early or when `iterate()` starts.
 */
function replayEvents(data: Database): EventReplay {
  const replay: EventReplay = {
    issues: [],
    runs: new Map(),
    effects: new Map(),
    leaseEpochs: new Map(),
    lastId: 0,
  };
  try {
    using events = data.prepare<EventRow, []>(
      "select id, run_id, seq, type, payload_json, previous_hash, hash, created_at from events order by run_id, seq",
    );
    const previousByRun = new Map<string, string | null>();
    for (const event of events.iterate()) {
      replay.lastId = Math.max(replay.lastId, event.id);
      const previous = previousByRun.get(event.run_id) ?? null;
      if (event.previous_hash !== previous) {
        replay.issues.push(`run ${event.run_id} event ${event.seq} previous hash mismatch`);
      }
      const expectedHash = sha256(
        `${event.run_id}\n${event.seq}\n${event.type}\n${event.payload_json}\n${event.previous_hash ?? ""}`,
      );
      if (event.hash !== expectedHash)
        replay.issues.push(`run ${event.run_id} event ${event.seq} hash mismatch`);
      previousByRun.set(event.run_id, event.hash);
      replayEvent(replay, event);
    }
  } catch (error) {
    replay.issues.push(`event verification failed: ${errorMessage(error)}`);
  }
  return replay;
}

function replayEvent(replay: EventReplay, event: EventRow): void {
  const path = `run ${event.run_id} event ${event.seq}`;
  const payload = parseJson(event.payload_json, `event ${event.run_id}/${event.seq}`);
  if (isRunProjectionEvent(event.type)) {
    const projection = objectRecord(payload, path);
    if (!hasProjectionFields(projection, runEventFields, path, replay.issues)) return;
    assertStatus(stringField(projection, "status", path));
    if (projection.id !== event.run_id) {
      replay.issues.push(`run ${event.run_id} event ${event.seq} run identity mismatch`);
    }
    replay.runs.set(event.run_id, projection);
  }
  if (event.type === "lease_claimed") {
    const claim = objectRecord(payload, "event payload");
    const runId = stringField(claim, "runid", "event payload");
    const leaseEpoch = numberField(claim, "leaseepoch", "event payload");
    if (runId !== event.run_id) {
      replay.issues.push(
        `run ${event.run_id} event ${event.seq} lease claim run identity mismatch`,
      );
    }
    replay.leaseEpochs.set(
      event.run_id,
      Math.max(replay.leaseEpochs.get(event.run_id) ?? 0, leaseEpoch),
    );
  }
  if (event.type.startsWith("effect_")) {
    const projection = objectRecord(payload, path);
    if (!hasProjectionFields(projection, effectProjectionFields, path, replay.issues)) return;
    const effectId = stringField(projection, "id", path);
    assertEffectStatus(stringField(projection, "status", path));
    replay.effects.set(effectId, projection);
  }
}

/**
 * @cc [label:product] omnipotence-doctor-snapshot
 * A report compares events and projections from one read snapshot, including on a readonly connection.
 */
export function doctor(data: Database): DoctorReport {
  return transact(data, () => doctorReport(data), true);
}

// repair supplies a verified replay only after locking and checking that its event tail is unchanged.
function doctorReport(data: Database, verified?: EventReplay): DoctorReport {
  const issues: string[] = [];
  const version = schemaVersion(data);
  if (version !== currentSchema) {
    return {
      ok: false,
      issues: [`database schema ${version} is unsupported; expected ${currentSchema}`],
    };
  }
  let replay = verified;
  if (!replay) {
    using integrity = data.prepare<{ integrity_check: string }, []>("pragma integrity_check");
    for (const row of integrity.iterate()) {
      if (row.integrity_check !== "ok") issues.push(`sqlite integrity: ${row.integrity_check}`);
    }
    replay = replayEvents(data);
  }
  issues.push(...replay.issues);
  const runById = checkRunProjections(data, replay, issues);
  checkEffectProjections(data, replay, issues);
  checkSessions(data, runById, issues);
  checkProfiles(data, issues);
  return { ok: issues.length === 0, issues };
}

function checkRunProjections(
  data: Database,
  replay: EventReplay,
  issues: string[],
): Map<string, RunRow> {
  const runById = new Map<string, RunRow>();
  using runRows = data.prepare<RunRow, []>("select * from runs order by id");
  for (const row of runRows.iterate()) {
    runById.set(row.id, row);
    const actual = runProjection(row, issues);
    const expected = replay.runs.get(row.id);
    if (!expected) {
      issues.push(`run ${row.id} projection has no event record`);
      continue;
    }
    compareProjection("run", row.id, actual, expected, runProjectionFields, issues);
    const durableLeaseEpoch = replay.leaseEpochs.get(row.id) ?? 0;
    if (row.lease_epoch !== durableLeaseEpoch) {
      issues.push(
        `run ${row.id} projection leaseepoch ${row.lease_epoch} does not match durable claim epoch ${durableLeaseEpoch}`,
      );
    }
  }
  for (const runId of replay.runs.keys()) {
    if (!runById.has(runId)) issues.push(`run ${runId} projection is missing`);
  }
  return runById;
}

function checkEffectProjections(data: Database, replay: EventReplay, issues: string[]): void {
  const seenEffects = new Set<string>();
  using effectRows = data.prepare<EffectRow, []>("select * from effects order by id");
  for (const row of effectRows.iterate()) {
    seenEffects.add(row.id);
    const actual = effectProjection(row, issues);
    const expected = replay.effects.get(row.id);
    if (!expected) {
      issues.push(`effect ${row.id} projection has no event record`);
      continue;
    }
    compareProjection("effect", row.id, actual, expected, effectProjectionFields, issues);
  }
  for (const effectId of replay.effects.keys()) {
    if (!seenEffects.has(effectId)) issues.push(`effect ${effectId} projection is missing`);
  }
}

function checkSessions(data: Database, runById: Map<string, RunRow>, issues: string[]): void {
  using sessionRows = data.prepare<{ session_id: string; run_id: string }, []>(
    "select session_id, run_id from sessions order by session_id",
  );
  const sessionByRun = new Map<string, string>();
  for (const binding of sessionRows.iterate()) {
    sessionByRun.set(binding.run_id, binding.session_id);
    const run = runById.get(binding.run_id);
    if (!run) {
      issues.push(`session ${binding.session_id} points to missing run ${binding.run_id}`);
      continue;
    }
    if (run.session_id !== binding.session_id) {
      issues.push(
        `session ${binding.session_id} points to run ${run.id} with projection session ${run.session_id ?? "<none>"}`,
      );
    }
    if (isTerminal(run.status)) {
      issues.push(`session ${binding.session_id} points to terminal run ${run.id}`);
    }
  }
  for (const run of runById.values()) {
    if (!run.session_id || isTerminal(run.status)) continue;
    if (sessionByRun.get(run.id) !== run.session_id) {
      issues.push(`run ${run.id} projection session ${run.session_id} has no matching binding`);
    }
  }
}

function checkProfiles(data: Database, issues: string[]): void {
  using currentProfiles = data.prepare<ProfileRow, []>("select * from profiles");
  using historyProfiles = data.prepare<ProfileRow, []>(
    "select * from profile_versions order by scope, project_root, version",
  );
  const latestProfile = new Map<string, ProfileRow>();
  for (const history of historyProfiles.iterate()) {
    const key = `${history.scope}\u0000${history.project_root}`;
    latestProfile.set(key, history);
    if (sha256(history.document_json) !== history.source_hash) {
      const root = history.project_root || "<global>";
      issues.push(
        `profile ${history.scope}:${root} retained version ${history.version} hash mismatch`,
      );
    }
  }
  const currentProfileKeys = new Set<string>();
  for (const current of currentProfiles.iterate()) {
    const key = `${current.scope}\u0000${current.project_root}`;
    currentProfileKeys.add(key);
    const retained = latestProfile.get(key);
    const root = current.project_root || "<global>";
    if (!retained) {
      issues.push(`profile ${current.scope}:${root} has no retained history`);
      continue;
    }
    if (
      current.version !== retained.version ||
      current.document_json !== retained.document_json ||
      current.source_hash !== retained.source_hash
    ) {
      issues.push(
        `profile ${current.scope}:${root} current record does not match retained version ${retained.version}`,
      );
    }
  }
  for (const [key, retained] of latestProfile) {
    if (currentProfileKeys.has(key)) continue;
    const root = retained.project_root || "<global>";
    issues.push(`profile ${retained.scope}:${root} retained history has no current record`);
  }
}

/**
 * Backs the file up, then rebuilds runs, effects, sessions and current profiles from the verified
 * event log and retained profile history, and appends a `repair` event to every run.
 *
 * @cc [label:product] omnipotence-repair-exclusion
 * Repair refuses live leases and an event log changed since verification; event verification and integrity checks do not hold the write lock.
 */
export function repair(data: Database, path: string): RepairResult {
  const backup = `${path}.backup-${Date.now()}`;
  data.run(`vacuum into '${backup.replaceAll("'", "''")}'`);
  const replay = transact(
    data,
    () => {
      using integrity = data.prepare<{ integrity_check: string }, []>("pragma integrity_check");
      for (const row of integrity.iterate()) {
        if (row.integrity_check !== "ok")
          throw new Error(`repair sqlite integrity: ${row.integrity_check}`);
      }
      return replayEvents(data);
    },
    true,
  );
  if (replay.issues.length > 0) {
    throw new Error(`repair event verification failed: ${replay.issues.join("; ")}`);
  }
  const report = transact(data, () => {
    const latest = data.query("select coalesce(max(id), 0) as id from events").get() as {
      id: number;
    };
    if (latest.id !== replay.lastId) throw new Error("event log changed during repair; retry");
    using leases = data.prepare<
      { id: string; leaseowner: string; leaseexpiresat: number | null },
      []
    >(
      "select id, lease_owner as leaseowner, lease_expires_at as leaseexpiresat from runs where lease_owner is not null",
    );
    for (const leased of leases.iterate()) {
      if (leaseIsLive(leased)) {
        throw new OmnipotenceError(
          "run_leased",
          `run ${leased.id} is leased by another engine; repair refused`,
          { runId: leased.id },
        );
      }
    }
    rebuildProjections(data, replay);
    using runRows = data.prepare<{ id: string }, []>("select id from runs order by id");
    for (const run of runRows.iterate()) {
      appendEvent(data, run.id, "repair", { backup });
    }
    const rebuilt = doctorReport(data, replay);
    if (!rebuilt.ok) throw new Error(`repair verification failed: ${rebuilt.issues.join("; ")}`);
    return rebuilt;
  });
  return { backup, report };
}

function rebuildProjections(data: Database, replay: EventReplay): void {
  using rows = data.prepare<EventRow, []>(
    "select id, run_id, seq, type, payload_json, previous_hash, hash, created_at from events order by id",
  );
  data.query("delete from sessions").run();
  data.query("delete from effects").run();
  data.query("delete from runs").run();
  data.query("delete from profiles").run();
  data
    .query(
      `insert into profiles(scope, project_root, version, document_json, source_hash, updated_at)
					select history.scope, history.project_root, history.version, history.document_json, history.source_hash, history.updated_at
					from profile_versions as history
					where history.version = (
						select max(candidate.version)
						from profile_versions as candidate
						where candidate.scope = history.scope and candidate.project_root = history.project_root
					)`,
    )
    .run();

  for (const row of rows.iterate()) {
    const payloadValue = parseJson(row.payload_json, `event ${row.run_id}/${row.seq}`);
    if (isRunProjectionEvent(row.type)) restoreRun(data, row, payloadValue, replay);
    if (row.type.startsWith("effect_")) restoreEffect(data, row, payloadValue);
    if (row.type === "session_bound") {
      const payload = objectRecord(payloadValue, "event payload");
      data
        .query("insert or replace into sessions(session_id, run_id) values (?, ?)")
        .run(stringField(payload, "sessionid", "event payload"), row.run_id);
    }
    if (row.type === "session_unbound") {
      const payload = objectRecord(payloadValue, "event payload");
      data
        .query("delete from sessions where session_id = ?")
        .run(stringField(payload, "sessionid", "event payload"));
    }
  }
}

function restoreRun(
  data: Database,
  row: EventRow,
  payloadValue: JsonValue,
  replay: EventReplay,
): void {
  const payload = objectRecord(payloadValue, "event payload");
  const id = stringField(payload, "id", "event payload");
  if (id !== row.run_id) throw new Error(`event ${row.id} run identity mismatch`);
  const mode = stringField(payload, "mode", "event payload");
  assertMode(mode);
  const status = stringField(payload, "status", "event payload");
  assertStatus(status);
  data
    .query(
      `insert into runs(
							id, session_id, process_id, process_version, process_hash,
							blueprint_name, blueprint_version,
							profile_json, user_profile_version, project_profile_version,
							mode, status, input_json, output_json, blocked_reason,
							max_turns, turns, fence, lease_owner, lease_epoch, lease_expires_at,
							created_at, updated_at
						) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						on conflict(id) do update set
							session_id = excluded.session_id,
							process_id = excluded.process_id,
							process_version = excluded.process_version,
							process_hash = excluded.process_hash,
							blueprint_name = excluded.blueprint_name,
							blueprint_version = excluded.blueprint_version,
							profile_json = excluded.profile_json,
							user_profile_version = excluded.user_profile_version,
							project_profile_version = excluded.project_profile_version,
							mode = excluded.mode,
							status = excluded.status,
							input_json = excluded.input_json,
							output_json = excluded.output_json,
							blocked_reason = excluded.blocked_reason,
							max_turns = excluded.max_turns,
							turns = excluded.turns,
							fence = excluded.fence,
							lease_owner = excluded.lease_owner,
							lease_epoch = excluded.lease_epoch,
							lease_expires_at = excluded.lease_expires_at,
							updated_at = excluded.updated_at`,
    )
    .run(
      id,
      typeof payload.sessionid === "string" ? payload.sessionid : null,
      stringField(payload, "processid", "event payload"),
      stringField(payload, "processversion", "event payload"),
      stringField(payload, "processhash", "event payload"),
      typeof payload.blueprintname === "string" ? payload.blueprintname : null,
      typeof payload.blueprintversion === "string" ? payload.blueprintversion : null,
      stableJson(payload.profile),
      typeof payload.userprofileversion === "number" ? payload.userprofileversion : null,
      typeof payload.projectprofileversion === "number" ? payload.projectprofileversion : null,
      mode,
      status,
      stableJson(payload.input),
      payload.output === null ? null : stableJson(payload.output),
      typeof payload.blockedreason === "string" ? payload.blockedreason : null,
      numberField(payload, "maxturns", "event payload"),
      numberField(payload, "turns", "event payload"),
      numberField(payload, "fence", "event payload"),
      null,
      replay.leaseEpochs.get(id) ?? 0,
      null,
      stringField(payload, "createdat", "event payload"),
      stringField(payload, "updatedat", "event payload"),
    );
}

function restoreEffect(data: Database, row: EventRow, payloadValue: JsonValue): void {
  const payload = objectRecord(payloadValue, "event payload");
  const effectId = stringField(payload, "id", "event payload");
  const runId = stringField(payload, "runid", "event payload");
  if (runId !== row.run_id) throw new Error(`event ${row.id} effect run identity mismatch`);
  const kind = stringField(payload, "kind", "event payload");
  const status = stringField(payload, "status", "event payload");
  assertKind(kind);
  assertEffectStatus(status);
  data
    .query(
      `insert into effects(
							id, run_id, effect_key, kind, input_json, input_hash, status, fence,
							value_json, error_json, dispatched_at, dispatching_at, created_at, updated_at
						) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						on conflict(id) do update set
							run_id = excluded.run_id,
							effect_key = excluded.effect_key,
							kind = excluded.kind,
							input_json = excluded.input_json,
							input_hash = excluded.input_hash,
							status = excluded.status,
							fence = excluded.fence,
							value_json = excluded.value_json,
							error_json = excluded.error_json,
							dispatched_at = excluded.dispatched_at,
							dispatching_at = excluded.dispatching_at,
							updated_at = excluded.updated_at`,
    )
    .run(
      effectId,
      runId,
      stringField(payload, "key", "event payload"),
      kind,
      stableJson(payload.input),
      stringField(payload, "inputhash", "event payload"),
      status,
      numberField(payload, "fence", "event payload"),
      payload.value === null ? null : stableJson(payload.value),
      payload.error === null ? null : stableJson(payload.error),
      typeof payload.dispatchedat === "string" ? payload.dispatchedat : null,
      typeof payload.dispatchingat === "string" ? payload.dispatchingat : null,
      stringField(payload, "createdat", "event payload"),
      stringField(payload, "updatedat", "event payload"),
    );
}

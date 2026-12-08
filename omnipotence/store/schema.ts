// The store's SQLite file: how a new one is published and an existing one opened, the schema v9
// tables and the migrations that reach them, the transaction wrapper, how each stored row decodes
// into its record, and the plain reads every store layer builds on.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  childRunPrefix,
  effectKinds,
  effectStatuses,
  orchestrationModes,
  runStatuses,
} from "../contract.ts";
import type {
  BlueprintRecord,
  EffectKind,
  EffectRecord,
  EffectStatus,
  EventRecord,
  JsonValue,
  OrchestrationMode,
  ProcessParent,
  ProfileRecord,
  ProfileScope,
  RunRecord,
  RunStatus,
} from "../contract.ts";
import {
  assertEffectKey,
  assertProcessId,
  assertVersion,
  objectRecord,
  parseJson,
} from "../schema.ts";

type AppendEvent = (data: Database, runId: string, type: string, payload: JsonValue) => unknown;

export const currentSchema = 9;

export interface RunRow {
  id: string;
  session_id: string | null;
  process_id: string;
  process_version: string;
  process_hash: string;
  blueprint_name: string | null;
  blueprint_version: string | null;
  profile_json: string;
  user_profile_version: number | null;
  project_profile_version: number | null;
  mode: string;
  status: string;
  input_json: string;
  output_json: string | null;
  blocked_reason: string | null;
  max_turns: number;
  turns: number;
  fence: number;
  lease_owner: string | null;
  lease_epoch: number;
  lease_expires_at: number | null;
  created_at: string;
  updated_at: string;
}

export interface EffectRow {
  id: string;
  run_id: string;
  effect_key: string;
  kind: string;
  input_json: string;
  input_hash: string;
  status: string;
  fence: number;
  value_json: string | null;
  error_json: string | null;
  dispatched_at: string | null;
  dispatching_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProfileRow {
  scope: string;
  project_root: string;
  version: number;
  document_json: string;
  source_hash: string;
  updated_at: string;
}

export interface BlueprintRow {
  name: string;
  version: string;
  source_path: string;
  install_path: string;
  content_hash: string;
  manifest_json: string;
  active: number;
  config_json: string;
  installed_at: string;
}

export interface EventRow {
  id: number;
  run_id: string;
  seq: number;
  type: string;
  payload_json: string;
  previous_hash: string | null;
  hash: string;
  created_at: string;
}

export function now(): string {
  return new Date().toISOString();
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMember(values: readonly string[], value: string): boolean {
  return values.includes(value);
}

export function assertStatus(value: string): asserts value is RunStatus {
  if (!isMember(runStatuses, value)) throw new Error(`invalid run status ${value}`);
}

export function assertMode(value: string): asserts value is OrchestrationMode {
  if (!isMember(orchestrationModes, value)) throw new Error(`invalid orchestration mode ${value}`);
}

export function assertKind(value: string): asserts value is EffectKind {
  if (!isMember(effectKinds, value)) throw new Error(`invalid effect kind ${value}`);
}

export function assertEffectStatus(value: string): asserts value is EffectStatus {
  if (!isMember(effectStatuses, value)) throw new Error(`invalid effect status ${value}`);
}

function assertScope(value: string): asserts value is ProfileScope {
  if (value !== "user" && value !== "project") throw new Error(`invalid profile scope ${value}`);
}

function nullableJson(value: string | null, path: string): JsonValue | null {
  return value === null ? null : parseJson(value, path);
}

export function parseRun(row: RunRow): RunRecord {
  assertMode(row.mode);
  assertStatus(row.status);
  return {
    id: row.id,
    sessionid: row.session_id,
    processid: row.process_id,
    processversion: row.process_version,
    processhash: row.process_hash,
    blueprintname: row.blueprint_name,
    blueprintversion: row.blueprint_version,
    profile: parseJson(row.profile_json, `run ${row.id} profile`),
    userprofileversion: row.user_profile_version,
    projectprofileversion: row.project_profile_version,
    mode: row.mode,
    status: row.status,
    input: parseJson(row.input_json, `run ${row.id} input`),
    output: nullableJson(row.output_json, `run ${row.id} output`),
    blockedreason: row.blocked_reason,
    maxturns: row.max_turns,
    turns: row.turns,
    fence: row.fence,
    leaseowner: row.lease_owner,
    leaseepoch: row.lease_epoch,
    leaseexpiresat: row.lease_expires_at,
    createdat: row.created_at,
    updatedat: row.updated_at,
  };
}

export function parseEffect(row: EffectRow): EffectRecord {
  assertKind(row.kind);
  assertEffectStatus(row.status);
  return {
    id: row.id,
    runid: row.run_id,
    key: row.effect_key,
    kind: row.kind,
    input: parseJson(row.input_json, `effect ${row.id} input`),
    inputhash: row.input_hash,
    status: row.status,
    fence: row.fence,
    value: nullableJson(row.value_json, `effect ${row.id} value`),
    error: nullableJson(row.error_json, `effect ${row.id} error`),
    dispatchedat: row.dispatched_at,
    dispatchingat: row.dispatching_at,
    createdat: row.created_at,
    updatedat: row.updated_at,
  };
}

export function parseProfile(row: ProfileRow): ProfileRecord {
  assertScope(row.scope);
  return {
    scope: row.scope,
    projectroot: row.project_root,
    version: row.version,
    document: parseJson(row.document_json, `${row.scope} profile`),
    sourcehash: row.source_hash,
    updatedat: row.updated_at,
  };
}

export function parseBlueprint(row: BlueprintRow): BlueprintRecord {
  return {
    name: row.name,
    version: row.version,
    sourcepath: row.source_path,
    installpath: row.install_path,
    contenthash: row.content_hash,
    manifest: parseJson(row.manifest_json, `blueprint ${row.name}@${row.version} manifest`),
    active: row.active === 1,
    config: parseJson(row.config_json, `blueprint ${row.name}@${row.version} config`),
    installedat: row.installed_at,
  };
}

export function parseEvent(row: EventRow): EventRecord {
  return {
    id: row.id,
    runid: row.run_id,
    seq: row.seq,
    type: row.type,
    payload: parseJson(row.payload_json, `event ${row.run_id}/${row.seq}`),
    previoushash: row.previous_hash,
    hash: row.hash,
    createdat: row.created_at,
  };
}

export function transact<Result>(
  data: Database,
  operation: () => Result,
  readonly = false,
): Result {
  data.run(readonly ? "begin" : "begin immediate");
  try {
    const result = operation();
    data.run("commit");
    return result;
  } catch (error) {
    data.run("rollback");
    throw error;
  }
}

export function schemaVersion(data: Database): number {
  const row = data.query<{ user_version: number }, []>("pragma user_version").get();
  if (!row) throw new Error("database did not report a schema version");
  return row.user_version;
}

// a new store is put in wal mode under a private name, then hard-linked into place. a link never
// replaces an existing file, so concurrent creators all open the first database published.
function publishDatabase(path: string): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const data = new Database(temporary, { create: true, strict: true });
    try {
      data.run("pragma journal_mode = wal");
    } finally {
      data.close();
    }
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Opens the store file at schema v9. A writable open publishes a missing file and migrates an
 * older schema, recording each migrated lease epoch through `appendEvent`; a readonly open never
 * creates or migrates.
 */
function openDatabase(path: string, readonly: boolean, appendEvent: AppendEvent): Database {
  // sqlite holds ":memory:" in memory: there is no file to publish and no wal journal.
  const onDisk = path !== ":memory:";
  if (!readonly && onDisk) {
    mkdirSync(dirname(path), { recursive: true });
    if (!statSync(path, { throwIfNoEntry: false })) publishDatabase(path);
  }
  // only publishDatabase creates a file; `readwrite` is explicit because bun:sqlite falls back
  // to read-write-create when no open flag is set.
  const data = new Database(path, {
    readonly,
    readwrite: !readonly,
    create: !readonly && !onDisk,
    strict: true,
  });
  try {
    data.run("pragma busy_timeout = 5000");
    data.run("pragma foreign_keys = on");
    if (readonly) {
      if (schemaVersion(data) === 8) {
        throw new Error(
          "database schema 8 requires migration; open it once with a command that writes",
        );
      }
      return data;
    }
    if (onDisk) {
      const mode = data.query("pragma journal_mode").get() as { journal_mode: string };
      if (mode.journal_mode !== "wal") {
        throw new Error(`database ${path} journal mode is ${mode.journal_mode}; expected wal`);
      }
    }
    data.run("pragma synchronous = full");
    transact(data, () => migrate(data, appendEvent));
    return data;
  } catch (error) {
    data.close();
    throw error;
  }
}

// v0 is a new file. v8 lacks lease_claimed events, so the durable lease epoch of each of its runs
// is recovered from the run row and its snapshots before the version moves on.
function migrate(data: Database, appendEvent: AppendEvent): void {
  const version = schemaVersion(data);
  if (version === currentSchema) return;
  if (version !== 0 && version !== 8) {
    throw new Error(`database schema ${version} is unsupported; expected ${currentSchema}`);
  }
  createSchema(data);
  if (version === 8) {
    // Finish reading the legacy epochs before appending to the same event table.
    const legacy = data
      .query<{ id: string; leaseepoch: number }, []>(`
					select runs.id, max(runs.lease_epoch, coalesce((
						select max(json_extract(payload_json, '$.leaseepoch'))
						from events
						where run_id = runs.id and type in ('run_created', 'run_status')
							and json_type(payload_json, '$.leaseepoch') in ('integer', 'real')
					), 0)) as leaseepoch
					from runs
					where not exists (
						select 1 from events where run_id = runs.id and type = 'lease_claimed'
					)
				`)
      .all();
    for (const { id, leaseepoch } of legacy) {
      if (leaseepoch > 0) appendEvent(data, id, "lease_claimed", { runid: id, leaseepoch });
    }
  }
  data.run(`pragma user_version = ${currentSchema}`);
}

// the statement text is stored in sqlite_master, so it stays byte for byte what releases wrote.
function createSchema(data: Database): void {
  data.run(`
			create table if not exists runs (
				id text primary key,
				session_id text,
				process_id text not null,
				process_version text not null,
				process_hash text not null,
				blueprint_name text,
				blueprint_version text,
				mode text not null,
				profile_json text not null,
				user_profile_version integer,
				project_profile_version integer,
				status text not null,
				input_json text not null,
				output_json text,
				blocked_reason text,
				max_turns integer not null,
				turns integer not null default 0,
				fence integer not null default 1,
				lease_owner text,
				lease_epoch integer not null default 0,
				lease_expires_at integer,
				created_at text not null,
				updated_at text not null
			);
			create table if not exists sessions (
				session_id text primary key,
				run_id text not null unique references runs(id) on delete cascade
			);
			create table if not exists events (
				id integer primary key autoincrement,
				run_id text not null,
				seq integer not null,
				type text not null,
				payload_json text not null,
				previous_hash text,
				hash text not null,
				created_at text not null,
				unique(run_id, seq)
			);
			create table if not exists effects (
				id text primary key,
				run_id text not null,
				effect_key text not null,
				kind text not null,
				input_json text not null,
				input_hash text not null,
				status text not null,
				fence integer not null,
				value_json text,
				error_json text,
				dispatched_at text,
				dispatching_at text,
				created_at text not null,
				updated_at text not null,
				unique(run_id, effect_key)
			);
			create table if not exists profiles (
				scope text not null,
				project_root text not null,
				version integer not null,
				document_json text not null,
				source_hash text not null,
				updated_at text not null,
				primary key(scope, project_root)
			);
			create table if not exists profile_versions (
				scope text not null,
				project_root text not null,
				version integer not null,
				document_json text not null,
				source_hash text not null,
				updated_at text not null,
				primary key(scope, project_root, version)
			);
			create table if not exists blueprints (
				name text not null,
				version text not null,
				source_path text not null,
				install_path text not null,
				content_hash text not null,
				manifest_json text not null,
				active integer not null default 0,
				config_json text not null,
				installed_at text not null,
				primary key(name, version)
			);
			create unique index if not exists one_active_blueprint on blueprints(name) where active = 1;
		`);
  data.run(
    "create index if not exists subprocess_child on effects(json_extract(input_json, '$.childrunid')) where kind = 'subprocess'",
  );
}

interface OwnershipGraph {
  readonly children: ReadonlyMap<string, readonly string[]>;
  readonly parents: ReadonlyMap<string, EffectRecord>;
}

/** The open database and the reads that append nothing; the registry and run writes extend it. */
export class StoreTables {
  protected readonly path: string;
  protected readonly data: Database;

  constructor(path: string, readonly: boolean, appendEvent: AppendEvent) {
    this.path = path;
    this.data = openDatabase(path, readonly, appendEvent);
  }

  close(): void {
    this.data.close();
  }

  listRuns(): RunRecord[] {
    const rows = this.data
      .query("select * from runs order by created_at desc, id desc")
      .all() as RunRow[];
    return rows.map(parseRun);
  }

  getRun(runId: string): RunRecord | null {
    const row = this.data.query("select * from runs where id = ?").get(runId) as RunRow | null;
    return row ? parseRun(row) : null;
  }

  protected requiredRun(runId: string): RunRecord {
    const run = this.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    return run;
  }

  findActiveRunByInput(key: string, value: string): RunRecord | null {
    const row = this.data
      .query(
        `select * from runs
				 where exists (
					select 1 from json_each(runs.input_json)
					 where json_each.key = ? and json_each.type = 'text' and json_each.value = ?
				 )
				   and id not like ?
				   and status not in ('completed', 'failed', 'halted')
				 order by created_at desc, id desc
				 limit 1`,
      )
      .get(key, value, `${childRunPrefix}%`) as RunRow | null;
    return row ? parseRun(row) : null;
  }

  getSessionRun(sessionId: string): RunRecord | null {
    const row = this.data
      .query(
        "select runs.* from sessions join runs on runs.id = sessions.run_id where sessions.session_id = ?",
      )
      .get(sessionId) as RunRow | null;
    return row ? parseRun(row) : null;
  }

  listEffects(runId: string): EffectRecord[] {
    const rows = this.data
      .query("select * from effects where run_id = ? order by created_at, id")
      .all(runId) as EffectRow[];
    return rows.map(parseEffect);
  }

  getEffect(runId: string, effectId: string): EffectRecord | null {
    const row = this.data
      .query("select * from effects where run_id = ? and id = ?")
      .get(runId, effectId) as EffectRow | null;
    return row ? parseEffect(row) : null;
  }

  getEffectByKey(runId: string, key: string): EffectRecord | null {
    const row = this.data
      .query("select * from effects where run_id = ? and effect_key = ?")
      .get(runId, key) as EffectRow | null;
    return row ? parseEffect(row) : null;
  }

  events(runId: string): EventRecord[] {
    const rows = this.data
      .query(
        "select id, run_id, seq, type, payload_json, previous_hash, hash, created_at from events where run_id = ? order by seq",
      )
      .all(runId) as EventRow[];
    return rows.map(parseEvent);
  }

  /**
   * @cc [label:product] omnipotence-scoped-ownership
   * Only the connected ownership tree is validated. Requested subprocesses may lack a persisted child, even after termination.
   */
  private ownershipGraph(runId: string): OwnershipGraph {
    const children = new Map<string, string[]>();
    const parents = new Map<string, EffectRecord>();
    const visited = new Set<string>();
    const pending = [runId];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const incoming = this.data
        .query(
          "select distinct run_id from effects where kind = 'subprocess' and json_extract(input_json, '$.childrunid') = ?",
        )
        .all(current) as Array<{ run_id: string }>;
      for (const parent of incoming) pending.push(parent.run_id);
      const rows = this.data
        .query(
          "select * from effects where run_id = ? and kind = 'subprocess' order by created_at, id",
        )
        .all(current) as EffectRow[];
      for (const row of rows) {
        const effect = parseEffect(row);
        const input = objectRecord(effect.input, `effect ${effect.key} input`);
        if (typeof input.childrunid !== "string") {
          throw new Error(`effect ${effect.key} input.childrunid: expected string`);
        }
        if (!this.data.query("select id from runs where id = ?").get(current)) {
          throw new Error(`subprocess parent run ${current} does not exist`);
        }
        if (!this.data.query("select id from runs where id = ?").get(input.childrunid)) {
          if (effect.status === "requested") continue;
          throw new Error(`subprocess child run ${input.childrunid} does not exist`);
        }
        if (parents.has(input.childrunid)) {
          throw new Error(`run ${input.childrunid} has ambiguous subprocess parents`);
        }
        parents.set(input.childrunid, effect);
        const siblings = children.get(current) ?? [];
        siblings.push(input.childrunid);
        children.set(current, siblings);
        pending.push(input.childrunid);
      }
    }
    return { children, parents };
  }

  // the root of a run's ownership tree and every run it owns, itself first; refuses any cycle.
  protected strictOwnership(runId: string): { rootRunId: string; runIds: string[] } {
    this.requiredRun(runId);
    const graph = this.ownershipGraph(runId);
    let current = runId;
    const ancestors = new Set<string>();
    while (true) {
      if (ancestors.has(current)) throw new Error(`run ${runId} has cyclic subprocess ownership`);
      ancestors.add(current);
      const parent = graph.parents.get(current);
      if (!parent) break;
      current = parent.runid;
    }
    const runIds: string[] = [];
    const seen = new Set<string>();
    const path = new Set<string>();
    const pending: Array<{ runId: string; leaving: boolean }> = [{ runId, leaving: false }];
    while (pending.length > 0) {
      const entry = pending.pop()!;
      if (entry.leaving) {
        path.delete(entry.runId);
        continue;
      }
      if (path.has(entry.runId)) throw new Error(`run ${runId} has cyclic subprocess ownership`);
      if (seen.has(entry.runId)) continue;
      seen.add(entry.runId);
      path.add(entry.runId);
      runIds.push(entry.runId);
      pending.push({ runId: entry.runId, leaving: true });
      for (const childRunId of graph.children.get(entry.runId) ?? []) {
        pending.push({ runId: childRunId, leaving: false });
      }
    }
    return { rootRunId: current, runIds };
  }

  parentProcessContext(childRunId: string): ProcessParent | null {
    const effect = this.ownershipGraph(childRunId).parents.get(childRunId);
    if (!effect) return null;
    const child = this.getRun(childRunId);
    if (!child) throw new Error(`subprocess child run ${childRunId} does not exist`);
    const parent = this.getRun(effect.runid);
    if (!parent) throw new Error(`subprocess parent run ${effect.runid} does not exist`);
    if (parent.id === child.id)
      throw new Error(`run ${childRunId} has itself as subprocess parent`);
    assertEffectKey(effect.key);
    assertProcessId(parent.processid);
    assertVersion(parent.processversion, "run.processversion");
    if ((parent.blueprintname !== null) !== (parent.blueprintversion !== null)) {
      throw new Error(`run ${parent.id} has incomplete blueprint identity`);
    }
    if (parent.blueprintname !== null && parent.blueprintversion !== null) {
      assertProcessId(parent.blueprintname);
      assertVersion(parent.blueprintversion, "run.blueprintversion");
    }
    return {
      runid: parent.id,
      effectkey: effect.key,
      processid: parent.processid,
      processversion: parent.processversion,
      blueprintname: parent.blueprintname,
      blueprintversion: parent.blueprintversion,
    };
  }

  rootRunId(runId: string): string {
    return this.strictOwnership(runId).rootRunId;
  }

  ownedRunIds(runId: string): string[] {
    return this.strictOwnership(runId).runIds;
  }
}

import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import type {
  CreateRunInput,
  EffectPost,
  EffectRecord,
  JsonValue,
  RunRecord,
  Store,
} from "../contract.ts";
import { OmnipotenceError } from "../errors.ts";
import { blueprintManifest, effects, profileDocument, reviewProcess } from "../fixtures.ts";
import { createStore } from "./index.ts";

const opened: Store[] = [];

afterEach(() => {
  setSystemTime();
  for (const store of opened.splice(0)) store.close();
});

function databasePath(): string {
  return join(workspace, "omnipotence.sqlite");
}

function open(options: { readonly?: boolean } = {}): Store {
  const store = createStore({ path: databasePath(), ...options });
  opened.push(store);
  return store;
}

function newRun(store: Store, extra: Partial<CreateRunInput> = {}): RunRecord {
  return store.createRun({
    processid: reviewProcess.id,
    processversion: reviewProcess.version,
    processhash: "source",
    sessionid: null,
    mode: "babysit",
    input: {},
    maxturns: 64,
    ...extra,
  });
}

function resultFor(
  effect: EffectRecord,
  status: EffectPost["status"],
  value: JsonValue = null,
): EffectPost {
  return {
    runid: effect.runid,
    effectid: effect.id,
    fence: effect.fence,
    inputhash: effect.inputhash,
    status,
    value,
  };
}

// the condition a caller branches on: an action's OmnipotenceError code, the run it names and its message.
function failure(
  action: () => unknown,
): { code: string; runId: string | null; message: string } | null {
  try {
    action();
  } catch (error) {
    if (!(error instanceof OmnipotenceError)) throw error;
    return { code: error.code, runId: error.runId, message: error.message };
  }
  return null;
}

const review = { key: "review", kind: "task", input: { request: "ship" } } as const;

// writes the database file behind the store's back, the way corruption or an older release leaves it.
function rawWrite(sql: string, ...params: string[]): void {
  const raw = new Database(databasePath());
  raw.run(sql, params);
  raw.close();
}

test("a session holds one active run until that run ends or the next one detaches it by id", () => {
  const store = open();
  const first = newRun(store, { sessionid: "s1" });
  expect(failure(() => newRun(store, { sessionid: "s1" }))).toEqual({
    code: "session_occupied",
    runId: first.id,
    message: "session s1 already has active run",
  });
  expect(store.getSessionRun("s1")?.id).toBe(first.id);
  store.transitionRun(first.id, "completed", { done: true });
  expect(store.getSessionRun("s1")).toBeNull();
  const second = newRun(store, { sessionid: "s1" });
  store.transitionRun(second.id, "running");
  store.transitionRun(second.id, "blocked", null, "stuck");
  expect(failure(() => newRun(store, { sessionid: "s1", detachrunid: first.id }))).toMatchObject({
    code: "session_occupied",
  });
  expect(() =>
    newRun(store, { sessionid: "s1", detachrunid: second.id, runid: second.id }),
  ).toThrow(`run ${second.id} already exists`);
  expect(store.getSessionRun("s1")?.id).toBe(second.id);
  const third = newRun(store, { sessionid: "s1", detachrunid: second.id });
  expect(store.getSessionRun("s1")?.id).toBe(third.id);
  expect(store.getRun(second.id)).toMatchObject({
    status: "blocked",
    blockedreason: "stuck",
    sessionid: null,
  });
});

test("runs and effects written through the store read back from a reopened database", () => {
  const writer = open();
  const run = newRun(writer, {
    sessionid: "s1",
    input: { request: "ship" },
    profile: { schema: 1, instructions: ["brief"] },
  });
  const effect = writer.requestEffect(run.id, review);
  const written = writer.getRun(run.id);
  writer.close();
  const reader = open({ readonly: true });
  expect(written).toMatchObject({
    status: "waiting_effect",
    sessionid: "s1",
    input: { request: "ship" },
    profile: { schema: 1, instructions: ["brief"] },
  });
  expect(reader.getRun(run.id)).toEqual(written);
  expect(reader.listEffects(run.id)).toEqual([effect]);
  expect(reader.getSessionRun("s1")?.id).toBe(run.id);
  const chain = reader.events(run.id);
  expect(chain.map((event) => event.previoushash)).toEqual([
    null,
    ...chain.slice(0, -1).map((event) => event.hash),
  ]);
});

test("a repeated effect request returns the stored effect, and a changed request or result is refused", () => {
  const store = open();
  const run = newRun(store);
  const effect = store.requestEffect(run.id, review);
  expect(effect.inputhash).toBe(effects.requested.inputhash);
  expect(store.requestEffect(run.id, review)).toEqual(effect);
  expect(() => store.requestEffect(run.id, { ...review, input: { request: "sink" } })).toThrow(
    "effect review input changed during replay",
  );
  const resolved = store.postEffect(resultFor(effect, "ok", { ok: true }));
  const settled = store.events(run.id).length;
  expect(store.postEffect(resultFor(effect, "ok", { ok: true }))).toEqual(resolved);
  expect(store.events(run.id)).toHaveLength(settled);
  expect(failure(() => store.postEffect(resultFor(effect, "ok", { ok: false })))).toEqual({
    code: "effect_conflict",
    runId: run.id,
    message: `effect ${effect.id} already has a conflicting result`,
  });
  expect(store.getEffect(run.id, effect.id)).toEqual(resolved);
});

test("moving a run to another session fences out results from the previous holder", () => {
  const store = open();
  const run = newRun(store, { sessionid: "s1" });
  const effect = store.requestEffect(run.id, review);
  expect(store.bindSession("s2", run.id)).toMatchObject({ sessionid: "s2", fence: 2 });
  expect(failure(() => store.postEffect(resultFor(effect, "ok", "done")))).toEqual({
    code: "stale_fence",
    runId: run.id,
    message: "stale fence 1; current fence is 2",
  });
  const current = { ...resultFor(effect, "ok", "done"), fence: 2 };
  expect(failure(() => store.postEffect({ ...current, inputhash: "0".repeat(64) }))).toEqual({
    code: "input_hash_mismatch",
    runId: run.id,
    message: `effect ${effect.id} input hash mismatch`,
  });
  expect(store.postEffect(current)).toMatchObject({
    status: "resolved_ok",
    fence: 2,
    value: "done",
  });
});

test("a live lease on the ownership root refuses every session move of a child run, even forced; once free, force binding halts the displaced run", () => {
  const store = open();
  const root = newRun(store);
  const occupant = newRun(store, { runid: "child-build", sessionid: "s1" });
  store.requestEffect(root.id, {
    key: "build",
    kind: "subprocess",
    input: { childrunid: occupant.id },
  });
  const next = newRun(store);
  const engine = `${process.pid}:engine`;
  store.claimRun(root.id, engine);
  const leased = {
    code: "run_leased",
    runId: root.id,
    message: `run ${root.id} is leased by another engine`,
  };
  expect(failure(() => store.bindSession("s1", next.id, true))).toEqual(leased);
  expect(failure(() => store.bindSession("s2", occupant.id, true))).toEqual(leased);
  expect(failure(() => store.unbindSession("s1"))).toEqual(leased);
  expect(store.getSessionRun("s1")?.id).toBe(occupant.id);
  store.releaseRun(root.id, engine, 1);
  expect(failure(() => store.bindSession("s1", next.id))).toEqual({
    code: "session_occupied",
    runId: occupant.id,
    message: `session s1 already has active run ${occupant.id}`,
  });
  expect(store.bindSession("s1", next.id, true).sessionid).toBe("s1");
  expect(store.getRun(occupant.id)).toMatchObject({ status: "halted", sessionid: null });
  expect(store.getSessionRun("s1")?.id).toBe(next.id);
});

test("an uncertain effect blocks its run and session moves until a recovery decision", () => {
  const store = open();
  const run = newRun(store, { sessionid: "s1" });
  const effect = store.requestEffect(run.id, review);
  expect(
    failure(() => store.resolveUncertain({ ...resultFor(effect, "ok"), decision: "confirm" })),
  ).toEqual({
    code: "effect_not_uncertain",
    runId: run.id,
    message: `effect ${effect.id} is not uncertain`,
  });
  store.postEffect(resultFor(effect, "uncertain"));
  expect(store.getRun(run.id)?.status).toBe("blocked");
  expect(failure(() => store.postEffect(resultFor(effect, "ok", "done")))).toEqual({
    code: "effect_uncertain",
    runId: run.id,
    message: `effect ${effect.id} is uncertain; use explicit recovery`,
  });
  expect(failure(() => store.bindSession("s2", run.id))).toEqual({
    code: "effect_uncertain",
    runId: run.id,
    message: `run ${run.id} has uncertain effect ${effect.id}; resolve it before session ownership changes`,
  });
  expect(store.getSessionRun("s1")?.id).toBe(run.id);
  const recovered = store.resolveUncertain({
    ...resultFor(effect, "uncertain"),
    decision: "fail",
    error: { sent: false },
  });
  expect(recovered).toMatchObject({ status: "resolved_error", error: { sent: false } });
  expect(store.bindSession("s2", run.id).sessionid).toBe("s2");
});

test("checking a post or a recovery refuses what the write refuses and returns the effect without writing, also on a readonly store", () => {
  const store = open();
  const run = newRun(store);
  const effect = store.requestEffect(run.id, review);
  const reader = open({ readonly: true });
  const written = store.events(run.id).length;
  expect(store.checkEffectPost(resultFor(effect, "ok", "done"))).toEqual(effect);
  expect(reader.checkEffectPost(resultFor(effect, "ok", "done"))).toEqual(effect);
  expect(store.events(run.id)).toHaveLength(written);
  expect(store.getEffect(run.id, effect.id)).toEqual(effect);
  expect(failure(() => reader.checkEffectPost({ ...resultFor(effect, "ok"), fence: 2 }))).toEqual({
    code: "stale_fence",
    runId: run.id,
    message: "stale fence 2; current fence is 1",
  });
  const recovery = { ...resultFor(effect, "uncertain"), decision: "retry" } as const;
  expect(failure(() => reader.checkUncertainResolution(recovery))).toMatchObject({
    code: "effect_not_uncertain",
  });
  const uncertain = store.postEffect(resultFor(effect, "uncertain"));
  expect(reader.checkUncertainResolution(recovery)).toEqual(uncertain);
  expect(failure(() => reader.checkEffectPost(resultFor(effect, "ok", "done")))).toMatchObject({
    code: "effect_uncertain",
  });

  const halted = newRun(store);
  const late = resultFor(store.requestEffect(halted.id, review), "ok", "late");
  store.transitionRun(halted.id, "halted", null, "halted by user");
  const refusal = {
    code: "illegal_transition",
    runId: halted.id,
    message: "illegal run transition halted -> running",
  };
  expect(failure(() => reader.checkEffectPost(late))).toEqual(refusal);
  expect(failure(() => store.postEffect(late))).toEqual(refusal);
});

test("checking and resolving an uncertain retry reject a sibling with an invalid kind", () => {
  const store = open();
  const run = newRun(store);
  const effect = store.requestEffect(run.id, review);
  const sibling = store.requestEffect(run.id, { key: "sibling", kind: "task", input: {} });
  store.postEffect(resultFor(effect, "uncertain"));
  rawWrite("update effects set kind = ? where id = ?", "broken", sibling.id);
  const reader = open({ readonly: true });
  const retry = { ...resultFor(effect, "uncertain"), decision: "retry" } as const;
  const message = "invalid effect kind broken";
  expect(() => reader.checkUncertainResolution(retry)).toThrow(message);
  expect(() => store.resolveUncertain(retry)).toThrow(message);
});

test("a finished run refuses new effects, session binds and further moves", () => {
  const store = open();
  const run = newRun(store);
  store.transitionRun(run.id, "completed", { done: true });
  const terminal = { code: "run_terminal", runId: run.id, message: `run ${run.id} is terminal` };
  expect(failure(() => store.requestEffect(run.id, review))).toEqual(terminal);
  expect(failure(() => store.bindSession("s1", run.id))).toEqual(terminal);
  expect(failure(() => store.transitionRun(run.id, "running"))).toEqual({
    code: "illegal_transition",
    runId: run.id,
    message: "illegal run transition completed -> running",
  });
  expect(store.getRun(run.id)).toMatchObject({ status: "completed", output: { done: true } });
});

test("a dispatch claim is not granted on an already-claimed effect or in a blocked run, and a dispatched effect blocks session moves", () => {
  const first = open();
  const second = open();
  const run = newRun(first, { sessionid: "s1" });
  const effect = first.requestEffect(run.id, review);
  expect(first.claimEffectDispatching(run.id, effect.id, 1, run.id).claimed).toBe(true);
  expect(second.claimEffectDispatching(run.id, effect.id, 1, run.id).claimed).toBe(false);
  first.markEffectDispatched(run.id, effect.id, 1);
  expect(() => second.bindSession("s2", run.id)).toThrow(
    `run ${run.id} has dispatched effect ${effect.id}; resolve it before session ownership changes`,
  );
  const other = newRun(first, { sessionid: "s3" });
  const waiting = first.requestEffect(other.id, review);
  second.transitionRun(other.id, "blocked", null, "stuck");
  expect(first.claimEffectDispatching(other.id, waiting.id, 1, other.id)).toMatchObject({
    claimed: false,
    effect: { status: "requested", dispatchingat: null },
  });
});

test("expiry alone never takes a lease from a live engine, but a dead engine's expired lease is reclaimed", () => {
  const store = open();
  const run = newRun(store);
  const live = `${process.pid}:engine-a`;
  const dead = "2147483647:engine-b"; // above the kernel's pid limit, so no process owns it
  const leased = {
    code: "run_leased",
    runId: run.id,
    message: `run ${run.id} is leased by another engine`,
  };
  expect(store.claimRun(run.id, live, 1000)).toBe(1);
  expect(failure(() => store.claimRun(run.id, dead))).toEqual(leased);
  setSystemTime(new Date(Date.now() + 2000));
  expect(failure(() => store.claimRun(run.id, dead))).toEqual(leased);
  expect(store.releaseRun(run.id, live, 1)).toBe(true);
  expect(store.claimRun(run.id, dead, 1000)).toBe(2);
  expect(failure(() => store.claimRun(run.id, live))).toEqual(leased);
  setSystemTime(new Date(Date.now() + 2000));
  expect(store.claimRun(run.id, live)).toBe(3);
});

test("a claim lasts five minutes by default, and only the current lease epoch releases it", () => {
  const store = open();
  const run = newRun(store);
  const owner = `${process.pid}:engine`;
  setSystemTime(new Date("2026-01-15T09:00:00.000Z"));
  expect(store.claimRun(run.id, owner)).toBe(1);
  expect(store.getRun(run.id)).toMatchObject({
    leaseowner: owner,
    leaseepoch: 1,
    leaseexpiresat: Date.parse("2026-01-15T09:05:00.000Z"),
  });
  expect(store.releaseRun(run.id, owner, 2)).toBe(false);
  expect(store.releaseRun(run.id, owner, 1)).toBe(true);
  expect(store.releaseRun(run.id, owner, 1)).toBe(false);
  expect(store.getRun(run.id)).toMatchObject({ leaseowner: null, leaseexpiresat: null });
});

test("the active run for an input is the newest unfinished root run holding that string at that key", () => {
  const store = open();
  const root = join("/", "home", "example", "app");
  setSystemTime(new Date("2026-01-15T09:00:00.000Z"));
  newRun(store, { runid: "run-a", input: { projectRoot: root } });
  setSystemTime(new Date("2026-01-15T09:01:00.000Z"));
  newRun(store, { runid: "run-c", input: { projectRoot: root } });
  newRun(store, { runid: "run-b", input: { projectRoot: root } });
  setSystemTime(new Date("2026-01-15T09:02:00.000Z"));
  newRun(store, { runid: "child-newer", input: { projectRoot: root } });
  const finished = newRun(store, { runid: "run-d", input: { projectRoot: root } });
  store.transitionRun(finished.id, "completed", { done: true });
  newRun(store, { runid: "run-e", input: { projectRoot: 7, ticket: "T-1" } });
  expect(store.findActiveRunByInput("projectRoot", root)?.id).toBe("run-c");
  expect(store.findActiveRunByInput("ticket", "T-1")?.id).toBe("run-e");
  expect(store.findActiveRunByInput("projectRoot", "7")).toBeNull();
  expect(store.findActiveRunByInput("entry", root)).toBeNull();
});

test("a child run's parent and root come from its own ownership tree, and a requested subprocess may lack a child", () => {
  const store = open();
  const root = newRun(store);
  const child = newRun(store, { runid: "child-build" });
  store.requestEffect(root.id, {
    key: "build",
    kind: "subprocess",
    input: { childrunid: child.id },
  });
  store.requestEffect(root.id, {
    key: "deploy",
    kind: "subprocess",
    input: { childrunid: "child-deploy" },
  });
  store.transitionRun(root.id, "completed", { done: true });
  const broken = newRun(store);
  const lost = store.requestEffect(broken.id, {
    key: "lost",
    kind: "subprocess",
    input: { childrunid: "child-lost" },
  });
  store.postEffect(resultFor(lost, "ok", "built"));
  expect(store.parentProcessContext(child.id)).toEqual({
    runid: root.id,
    effectkey: "build",
    processid: "delivery.review",
    processversion: "1.0.0",
    blueprintname: null,
    blueprintversion: null,
  });
  expect(store.parentProcessContext(root.id)).toBeNull();
  expect(store.rootRunId(child.id)).toBe(root.id);
  expect(store.ownedRunIds(root.id)).toEqual([root.id, "child-build"]);
  expect(() => store.ownedRunIds(broken.id)).toThrow(
    "subprocess child run child-lost does not exist",
  );
});

test("doctor reports projection drift and repair rebuilds the projection from the event log", () => {
  const store = open();
  const run = newRun(store);
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
  rawWrite("update runs set status = 'completed' where id = ?", run.id);
  const report = open({ readonly: true }).doctor();
  expect(report).toEqual({ ok: false, issues: [expect.stringContaining(run.id)] });
  const repaired = store.repair();
  expect(repaired.report).toEqual({ ok: true, issues: [] });
  expect(existsSync(repaired.backup)).toBe(true);
  expect(store.getRun(run.id)?.status).toBe("created");
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
});

test("repair refuses while an engine holds a live lease", () => {
  const store = open();
  const run = newRun(store);
  store.claimRun(run.id, `${process.pid}:engine`);
  expect(failure(() => store.repair())).toEqual({
    code: "run_leased",
    runId: run.id,
    message: `run ${run.id} is leased by another engine; repair refused`,
  });
  expect(store.getRun(run.id)?.leaseowner).toBe(`${process.pid}:engine`);
});

test("repair refuses a tampered event log and leaves the projections as they were", () => {
  const store = open();
  const run = newRun(store, { input: { request: "ship" } });
  rawWrite(
    "update events set payload_json = replace(payload_json, 'ship', 'sink') where run_id = ? and seq = 1",
    run.id,
  );
  expect(store.doctor().ok).toBe(false);
  expect(() => store.repair()).toThrow("repair event verification failed");
  expect(store.getRun(run.id)?.input).toEqual({ request: "ship" });
});

test("the first writable open upgrades a schema 8 database and records its lease epochs as claims", () => {
  const run = newRun(open());
  rawWrite("update runs set lease_epoch = 3");
  rawWrite("pragma user_version = 8");
  expect(() => open({ readonly: true })).toThrow(
    "database schema 8 requires migration; open it once with a command that writes",
  );
  const store = open();
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
  expect(store.claimRun(run.id, `${process.pid}:engine`)).toBe(4);
});

test("a database from an unsupported older schema is refused, not migrated", () => {
  open().close();
  rawWrite("pragma user_version = 7");
  expect(() => open()).toThrow("database schema 7 is unsupported");
});

test("a profile update that throws leaves no new version behind", () => {
  const store = open();
  store.writeProfile("user", "", { schema: 1 });
  expect(() =>
    store.writeProfile("user", "", () => {
      throw new TypeError("profile.tools: expected object");
    }),
  ).toThrow("profile.tools: expected object");
  expect(store.profileHistory("user", "").map((record) => record.version)).toEqual([1]);
  expect(store.getProfile("user", "")?.version).toBe(1);
});

test("a profile updater sees the latest version, and history lists every version oldest first", () => {
  const store = open();
  const root = join("/", "home", "example", "app");
  store.writeProfile("project", root, { schema: 1 });
  store.writeProfile("project", root, profileDocument);
  const seen: (number | null)[] = [];
  store.writeProfile("project", root, (current) => {
    seen.push(current?.version ?? null);
    return { schema: 1, instructions: ["third"] };
  });
  expect(seen).toEqual([2]);
  expect(
    store.profileHistory("project", root).map((record) => [record.version, record.document]),
  ).toEqual([
    [1, { schema: 1 }],
    [2, profileDocument],
    [3, { schema: 1, instructions: ["third"] }],
  ]);
});

test("a blueprint write migrates config from the active version, and a pinned version cannot be deleted", () => {
  const store = open();
  const install = (
    version: string,
    config: JsonValue,
    update?: Parameters<Store["writeBlueprint"]>[1],
  ) =>
    store.writeBlueprint(
      {
        name: "pack",
        version,
        sourcepath: join(workspace, "pack"),
        installpath: join(workspace, "installed", version),
        contenthash: "a".repeat(64),
        manifest: blueprintManifest,
        active: true,
        config,
      },
      update,
    );
  install("0.9.0", { color: "blue" });
  const upgraded = install("1.0.0", {}, (active) => ({
    from: active?.version ?? null,
    color: "red",
  }));
  expect(upgraded.config).toEqual({ from: "0.9.0", color: "red" });
  const run = newRun(store, { blueprintname: "pack", blueprintversion: "1.0.0" });
  expect(() => store.deleteBlueprint("pack", "1.0.0", "0.9.0")).toThrow(
    `blueprint pack@1.0.0 is pinned by active run ${run.id}`,
  );
  expect(store.deleteBlueprint("pack", "2.0.0")).toBe(false);
  store.transitionRun(run.id, "completed", { done: true });
  expect(store.deleteBlueprint("pack", "1.0.0", "0.9.0")).toBe(true);
  expect(store.listBlueprints("pack").map((record) => [record.version, record.active])).toEqual([
    ["0.9.0", true],
  ]);
});

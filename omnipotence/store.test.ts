import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { omnipotencedbpath } from "./contracts.ts";
import type { jsonvalue } from "./contracts.ts";
import { orchestrationstore } from "./store.ts";
import type { createruninput, effectpost, effectrecord, runrecord, storeoptions } from "./store.ts";

const opened: orchestrationstore[] = [];

afterEach(() => {
  setSystemTime();
  for (const store of opened.splice(0)) store.close();
});

function open(options?: storeoptions): orchestrationstore {
  const store = new orchestrationstore(omnipotencedbpath(), options);
  opened.push(store);
  return store;
}

function newrun(store: orchestrationstore, extra: Partial<createruninput> = {}): runrecord {
  return store.createrun({
    processid: "delivery.review",
    processversion: "1.0.0",
    processhash: "source",
    sessionid: null,
    mode: "babysit",
    input: {},
    maxturns: 64,
    ...extra,
  });
}

function resultfor(
  effect: effectrecord,
  status: effectpost["status"],
  value: jsonvalue = null,
): effectpost {
  return {
    runid: effect.runid,
    effectid: effect.id,
    fence: effect.fence,
    inputhash: effect.inputhash,
    status,
    value,
  };
}

const review = { key: "review", kind: "task", input: { request: "ship" } } as const;

// writes the database file behind the store's back, the way corruption or an older release leaves it.
function rawwrite(sql: string, ...params: string[]): void {
  const raw = new Database(omnipotencedbpath());
  raw.run(sql, params);
  raw.close();
}

test("a session holds one active run until that run ends", () => {
  const store = open();
  const first = newrun(store, { sessionid: "s1" });
  expect(() => newrun(store, { sessionid: "s1" })).toThrow("session s1 already has active run");
  expect(store.getsessionrun("s1")?.id).toBe(first.id);
  store.transitionrun(first.id, "completed", { done: true });
  expect(store.getsessionrun("s1")).toBeNull();
  expect(newrun(store, { sessionid: "s1" }).sessionid).toBe("s1");
});

test("runs and effects written through the store read back from a reopened database", () => {
  const writer = open();
  const run = newrun(writer, {
    sessionid: "s1",
    input: { request: "ship" },
    profile: { schema: 1, instructions: ["brief"] },
  });
  const effect = writer.requesteffect(run.id, review);
  const written = writer.getrun(run.id);
  writer.close();
  const reader = open({ readonly: true });
  expect(written).toMatchObject({
    status: "waiting_effect",
    sessionid: "s1",
    input: { request: "ship" },
    profile: { schema: 1, instructions: ["brief"] },
  });
  expect(reader.getrun(run.id)).toEqual(written);
  expect(reader.listeffects(run.id)).toEqual([effect]);
  expect(reader.getsessionrun("s1")?.id).toBe(run.id);
});

test("a repeated effect request returns the stored effect, and a changed request or result is refused", () => {
  const store = open();
  const run = newrun(store);
  const effect = store.requesteffect(run.id, review);
  expect(store.requesteffect(run.id, review)).toEqual(effect);
  expect(() => store.requesteffect(run.id, { ...review, input: { request: "sink" } })).toThrow(
    "effect review input changed during replay",
  );
  const resolved = store.posteffect(resultfor(effect, "ok", { ok: true }));
  expect(() => store.posteffect(resultfor(effect, "ok", { ok: false }))).toThrow(
    `effect ${effect.id} already has a conflicting result`,
  );
  expect(store.geteffect(run.id, effect.id)).toEqual(resolved);
});

test("moving a run to another session fences out results from the previous holder", () => {
  const store = open();
  const run = newrun(store, { sessionid: "s1" });
  const effect = store.requesteffect(run.id, review);
  expect(store.bindsession("s2", run.id)).toMatchObject({ sessionid: "s2", fence: 2 });
  expect(() => store.posteffect(resultfor(effect, "ok", "done"))).toThrow(
    "stale fence 1; current fence is 2",
  );
  const current = { ...resultfor(effect, "ok", "done"), fence: 2 };
  expect(() => store.posteffect({ ...current, inputhash: "0".repeat(64) })).toThrow(
    `effect ${effect.id} input hash mismatch`,
  );
  expect(store.posteffect(current)).toMatchObject({
    status: "resolved_ok",
    fence: 2,
    value: "done",
  });
});

test("a live lease on the ownership root refuses every session move of a child run, even forced; once free, force binding halts the displaced run", () => {
  const store = open();
  const root = newrun(store);
  const occupant = newrun(store, { runid: "child-build", sessionid: "s1" });
  store.requesteffect(root.id, {
    key: "build",
    kind: "subprocess",
    input: { childrunid: occupant.id },
  });
  const next = newrun(store);
  const engine = `${process.pid}:engine`;
  store.claimrun(root.id, engine);
  const leased = `run ${root.id} is leased by another engine`;
  expect(() => store.bindsession("s1", next.id, true)).toThrow(leased);
  expect(() => store.bindsession("s2", occupant.id, true)).toThrow(leased);
  expect(() => store.unbindsession("s1")).toThrow(leased);
  expect(store.getsessionrun("s1")?.id).toBe(occupant.id);
  store.releaserun(root.id, engine, 1);
  expect(() => store.bindsession("s1", next.id)).toThrow(
    `session s1 already has active run ${occupant.id}`,
  );
  expect(store.bindsession("s1", next.id, true).sessionid).toBe("s1");
  expect(store.getrun(occupant.id)).toMatchObject({ status: "halted", sessionid: null });
  expect(store.getsessionrun("s1")?.id).toBe(next.id);
});

test("an uncertain effect blocks its run and session moves until a recovery decision", () => {
  const store = open();
  const run = newrun(store, { sessionid: "s1" });
  const effect = store.requesteffect(run.id, review);
  store.posteffect(resultfor(effect, "uncertain"));
  expect(store.getrun(run.id)?.status).toBe("blocked");
  expect(() => store.bindsession("s2", run.id)).toThrow(
    `run ${run.id} has uncertain effect ${effect.id}; resolve it before session ownership changes`,
  );
  expect(store.getsessionrun("s1")?.id).toBe(run.id);
  const recovered = store.resolveuncertain({
    ...resultfor(effect, "uncertain"),
    decision: "fail",
    error: { sent: false },
  });
  expect(recovered).toMatchObject({ status: "resolved_error", error: { sent: false } });
  expect(store.bindsession("s2", run.id).sessionid).toBe("s2");
});

test("a second dispatch claim on an already-claimed effect is not granted, and a dispatched effect blocks session moves", () => {
  const first = open();
  const second = open();
  const run = newrun(first, { sessionid: "s1" });
  const effect = first.requesteffect(run.id, review);
  expect(first.claimeffectdispatching(run.id, effect.id, 1).claimed).toBe(true);
  expect(second.claimeffectdispatching(run.id, effect.id, 1).claimed).toBe(false);
  first.markeffectdispatched(run.id, effect.id, 1);
  expect(() => second.bindsession("s2", run.id)).toThrow(
    `run ${run.id} has dispatched effect ${effect.id}; resolve it before session ownership changes`,
  );
});

test("expiry alone never takes a lease from a live engine, but a dead engine's expired lease is reclaimed", () => {
  const store = open();
  const run = newrun(store);
  const live = `${process.pid}:engine-a`;
  const dead = "2147483647:engine-b"; // above the kernel's pid limit, so no process owns it
  expect(store.claimrun(run.id, live, 1000)).toBe(1);
  expect(() => store.claimrun(run.id, dead)).toThrow(`run ${run.id} is leased by another engine`);
  setSystemTime(new Date(Date.now() + 2000));
  expect(() => store.claimrun(run.id, dead)).toThrow(`run ${run.id} is leased by another engine`);
  expect(store.releaserun(run.id, live, 1)).toBe(true);
  expect(store.claimrun(run.id, dead, 1000)).toBe(2);
  expect(() => store.claimrun(run.id, live)).toThrow(`run ${run.id} is leased by another engine`);
  setSystemTime(new Date(Date.now() + 2000));
  expect(store.claimrun(run.id, live)).toBe(3);
});

test("doctor reports projection drift and repair rebuilds the projection from the event log", () => {
  const store = open();
  const run = newrun(store);
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
  rawwrite("update runs set status = 'completed' where id = ?", run.id);
  const report = open({ readonly: true }).doctor();
  expect(report).toEqual({ ok: false, issues: [expect.stringContaining(run.id)] });
  const repaired = store.repair();
  expect(repaired.report).toEqual({ ok: true, issues: [] });
  expect(existsSync(repaired.backup)).toBe(true);
  expect(store.getrun(run.id)?.status).toBe("created");
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
});

test("repair refuses while an engine holds a live lease", () => {
  const store = open();
  const run = newrun(store);
  store.claimrun(run.id, `${process.pid}:engine`);
  expect(() => store.repair()).toThrow(`run ${run.id} is leased by another engine; repair refused`);
  expect(store.getrun(run.id)?.leaseowner).toBe(`${process.pid}:engine`);
});

test("repair refuses a tampered event log and leaves the projections as they were", () => {
  const store = open();
  const run = newrun(store, { input: { request: "ship" } });
  rawwrite(
    "update events set payload_json = replace(payload_json, 'ship', 'sink') where run_id = ? and seq = 1",
    run.id,
  );
  expect(store.doctor().ok).toBe(false);
  expect(() => store.repair()).toThrow("repair event verification failed");
  expect(store.getrun(run.id)?.input).toEqual({ request: "ship" });
});

test("the first writable open upgrades a schema 8 database and records its lease epochs as claims", () => {
  const run = newrun(open());
  rawwrite("update runs set lease_epoch = 3");
  rawwrite("pragma user_version = 8");
  expect(() => open({ readonly: true })).toThrow(
    "database schema 8 requires migration; open it once with a command that writes",
  );
  const store = open();
  expect(store.doctor()).toEqual({ ok: true, issues: [] });
  expect(store.claimrun(run.id, `${process.pid}:engine`)).toBe(4);
});

test("a database from an unsupported older schema is refused, not migrated", () => {
  open().close();
  rawwrite("pragma user_version = 7");
  expect(() => open()).toThrow("database schema 7 is unsupported");
});

test("a profile update that throws leaves no new version behind", () => {
  const store = open();
  store.writeprofile("user", "", { schema: 1 });
  expect(() =>
    store.writeprofile("user", "", () => {
      throw new TypeError("profile.tools: expected object");
    }),
  ).toThrow("profile.tools: expected object");
  expect(store.profilehistory("user", "").map((record) => record.version)).toEqual([1]);
  expect(store.getprofile("user", "")?.version).toBe(1);
});

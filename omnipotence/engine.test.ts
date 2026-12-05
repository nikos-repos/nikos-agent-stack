import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import type {
  AdvanceResult,
  EffectRecord,
  Engine,
  EnginePost,
  HookRegistry,
  JsonValue,
  OrchestrationMode,
  ProcessContext,
  ProfileSnapshot,
  Store,
} from "./contract.ts";
import { createEngine } from "./engine.ts";
import { errorMessage } from "./errors.ts";
import { reviewProcess } from "./fixtures.ts";
import { createHookRegistry } from "./hooks.ts";
import { modes } from "./modes.ts";
import { defineHook, defineProcess, mergePatch, objectRecord } from "./schema.ts";
import { createStore } from "./store/index.ts";

const opened: Store[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

// each engine opens its own connection to the test's one database, as engines in separate sessions do.
function newEngine(): { engine: Engine; store: Store; hooks: HookRegistry } {
  const store = createStore({ path: join(workspace, "omnipotence.sqlite") });
  opened.push(store);
  const hooks = createHookRegistry();
  return { engine: createEngine({ store, hooks, modes }), store, hooks };
}

function start(
  engine: Engine,
  processId: string,
  mode: OrchestrationMode = "babysit",
  input: JsonValue = {},
) {
  return engine.start({ processid: processId, sessionid: null, mode, input });
}

function waitingOn(result: AdvanceResult): EffectRecord {
  if (result.status !== "waiting") throw new Error(`expected a waiting run, got ${result.status}`);
  return result.effects[0];
}

function resultFor(
  rootRunId: string,
  effect: EffectRecord,
  status: EnginePost["status"],
  value: JsonValue = null,
): EnginePost {
  return {
    rootrunid: rootRunId,
    runid: effect.runid,
    effectid: effect.id,
    fence: effect.fence,
    inputhash: effect.inputhash,
    status,
    value,
  };
}

// the error a promise rejects with; a promise that resolves fails the test.
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

// starts the review process; the run then waits on its one review task.
async function reviewing(definition = reviewProcess, mode: OrchestrationMode = "babysit") {
  const { engine, store, hooks } = newEngine();
  engine.register(definition);
  const started = await start(engine, definition.id, mode, { request: "ship" });
  return { engine, store, hooks, started, root: started.run.id, effect: waitingOn(started) };
}

const approval = defineProcess({
  id: "delivery.approval",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(ctx) {
    const optional = await ctx.breakpoint("optional", { question: "ship?" });
    const required = await ctx.breakpoint("required", { question: "really?", required: true });
    return { optional, required };
  },
});

const child = defineProcess({
  id: "delivery.child",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(ctx, input: JsonValue) {
    const built = await ctx.task("compile", input);
    if (built === "crash") throw new Error("compiler crashed");
    if (built === "skip") ctx.halt("nothing to build");
    return { built, parent: ctx.parent };
  },
});

const parent = defineProcess({
  id: "delivery.parent",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(ctx) {
    return { child: await ctx.subprocess("build", "delivery.child", { target: "app" }) };
  },
});

test("a run resolves the highest active process version unless a version is requested", () => {
  const { engine } = newEngine();
  engine.register(defineProcess({ ...reviewProcess, version: "1.2.0" }));
  engine.register(defineProcess({ ...reviewProcess, version: "1.10.0" }));
  engine.register(defineProcess({ ...reviewProcess, version: "1.11.0", active: false }));
  expect(engine.resolveProcess("delivery.review").version).toBe("1.10.0");
  expect(engine.resolveProcess("delivery.review", "1.2.0").version).toBe("1.2.0");
  expect(() => engine.resolveProcess("delivery.missing")).toThrow(
    "process delivery.missing is not registered",
  );
  for (const name of ["pack", "kit"]) {
    engine.register(
      defineProcess({ ...reviewProcess, version: "2.0.0", blueprint: { name, version: "1.0.0" } }),
    );
  }
  expect(() => engine.resolveProcess("delivery.review")).toThrow(
    "process delivery.review@2.0.0 is ambiguous across blueprints",
  );
});

test("start refuses input that breaks the process schema, or an unsupported mode, before storing a run", async () => {
  const { engine, store } = newEngine();
  engine.register(reviewProcess);
  expect(
    (await rejection(start(engine, reviewProcess.id, "babysit", { request: 3 }))).message,
  ).toContain("run.input.request: expected string");
  expect(
    (
      await rejection(
        start(engine, reviewProcess.id, "turbo" as OrchestrationMode, { request: "ship" }),
      )
    ).message,
  ).toContain("unsupported orchestration mode turbo");
  expect(store.listRuns()).toEqual([]);
});

test("a run waits for its task result and then completes with the process output", async () => {
  const { engine, started, root, effect } = await reviewing();
  expect(started).toMatchObject({
    status: "waiting",
    run: { status: "waiting_effect" },
    effects: [
      { key: "review", kind: "task", input: { request: "ship" }, status: "requested", fence: 1 },
    ],
  });
  // the returned run is read after the root lease is released, so it no longer names a lease owner.
  expect(await engine.postEffect(resultFor(root, effect, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
    run: { status: "completed", leaseowner: null },
  });
});

test("an error or cancelled result reaches the process as an effect failure", async () => {
  const { engine } = newEngine();
  engine.register(
    defineProcess({
      id: "delivery.guarded",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run(ctx) {
        try {
          return { value: await ctx.task("send", null) };
        } catch (error) {
          // a pending effect also arrives as a rejection; only an effect failure is handled here.
          if (!(error instanceof Error) || error.name !== "effectexecutionerror") throw error;
          return { caught: error.name };
        }
      },
    }),
  );
  for (const outcome of [
    { status: "error", error: { reason: "rejected" } },
    { status: "cancelled" },
  ] as const) {
    const started = await start(engine, "delivery.guarded");
    const post = { ...resultFor(started.run.id, waitingOn(started), outcome.status), ...outcome };
    expect(await engine.postEffect(post)).toMatchObject({
      status: "completed",
      output: { caught: "effectexecutionerror" },
    });
  }
});

test("a process output that breaks the output schema fails the run", async () => {
  const { engine } = newEngine();
  engine.register(
    defineProcess({
      ...reviewProcess,
      async run() {
        return { accepted: "yes" };
      },
    }),
  );
  expect(await start(engine, reviewProcess.id, "babysit", { request: "ship" })).toMatchObject({
    status: "failed",
    error: "process.output.accepted: expected boolean",
    run: { status: "failed" },
  });
});

test("posting the same result again reports a duplicate and changes nothing", async () => {
  const { engine, store, root, effect } = await reviewing();
  const post = resultFor(root, effect, "ok", "approve");
  // a commit stores the result without advancing the run.
  expect(await engine.commitEffect(post)).toMatchObject({
    status: "committed",
    run: { status: "running", output: null },
  });
  const done = await engine.postEffect(post);
  const resolved = store.getEffect(effect.runid, effect.id);
  expect(await engine.commitEffect(post)).toMatchObject({
    status: "duplicate",
    run: { status: "completed", output: { accepted: true }, turns: done.run.turns },
  });
  expect(store.getEffect(effect.runid, effect.id)).toEqual(resolved);
});

test("an engine cannot advance a run while another engine holds its lease", async () => {
  const { engine: holder } = newEngine();
  const { engine: rival } = newEngine();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holder.register(
    defineProcess({
      id: "delivery.slow",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run() {
        entered.resolve();
        await release.promise;
        return {};
      },
    }),
  );
  const running = holder.start({
    runid: "run-1",
    processid: "delivery.slow",
    sessionid: null,
    mode: "babysit",
    input: {},
  });
  await entered.promise;
  try {
    const leased = await rejection(rival.advance("run-1"));
    expect(leased.message).toContain("run run-1 is leased by another engine");
    expect(leased).toHaveProperty("code", "run_leased");
  } finally {
    release.resolve();
  }
  expect(await running).toMatchObject({ status: "completed" });
  expect(await rival.advance("run-1")).toMatchObject({ status: "completed" });
});

test("a root lease the engine can no longer release fails the operation, beside any error it threw", async () => {
  const { engine, store } = newEngine();
  let entered = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  engine.register(
    defineProcess({
      id: "delivery.slow",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run() {
        entered.resolve();
        await release.promise;
        return {};
      },
    }),
  );
  // drops the lease the engine holds mid-operation, as a takeover after the lease expired would.
  const dropLease = (runId: string): boolean => {
    const run = store.getRun(runId);
    return (
      run !== null &&
      run.leaseowner !== null &&
      store.releaseRun(runId, run.leaseowner, run.leaseepoch)
    );
  };
  const slow = { processid: "delivery.slow", sessionid: null, mode: "babysit" as const, input: {} };

  const completing = engine.start({ ...slow, runid: "run-1" });
  await entered.promise;
  expect(dropLease("run-1")).toBe(true);
  release.resolve();
  expect((await rejection(completing)).message).toBe("run run-1 lease 2 could not be released");
  expect(store.getRun("run-1")).toMatchObject({ status: "completed" });

  entered = Promise.withResolvers<void>();
  release = Promise.withResolvers<void>();
  const failing = engine.start({ ...slow, runid: "run-2" });
  await entered.promise;
  expect(dropLease("run-2")).toBe(true);
  expect(await engine.halt("run-2", "stopped by user")).toMatchObject({ status: "halted" });
  release.resolve();
  const failure = await rejection(failing);
  expect(failure).toBeInstanceOf(SuppressedError);
  expect(errorMessage(failure)).toBe(
    "run run-2 lease 2 could not be released (while handling: illegal run transition halted -> failed)",
  );
});

test("a process context ends when process.run settles, after its in-flight calls drain under the root lease", async () => {
  const { engine, hooks } = newEngine();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  hooks.register(
    defineHook({
      id: "delivery.hold",
      version: "1.0.0",
      phase: "effect_requested",
      timeoutms: 60_000,
      async run() {
        entered.resolve();
        await release.promise;
        throw new Error("mail down");
      },
    }),
  );
  const contexts: ProcessContext[] = [];
  engine.register(
    defineProcess({
      id: "delivery.eager",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run(ctx) {
        contexts.push(ctx);
        void ctx.task("held", null);
        throw new Error("process crashed");
      },
    }),
  );
  const running = engine.start({
    runid: "run-1",
    processid: "delivery.eager",
    sessionid: null,
    mode: "babysit",
    input: {},
  });
  await entered.promise;
  try {
    // process.run has already thrown; the held call keeps the operation, and its root lease, open.
    expect(await rejection(engine.advance("run-1"))).toHaveProperty("code", "run_leased");
  } finally {
    release.resolve();
  }
  expect(await running).toMatchObject({
    status: "failed",
    error:
      "run run-1 context calls failed after the process settled: process crashed; hook delivery.hold failed during effect_requested: mail down",
  });
  expect((await rejection(contexts[0].task("late", null))).message).toBe(
    "run run-1 process context has ended",
  );
});

test("an uncertain result blocks the run until it is confirmed explicitly", async () => {
  const { engine, root, effect } = await reviewing();
  expect(await engine.postEffect(resultFor(root, effect, "uncertain"))).toMatchObject({
    status: "blocked",
    run: { status: "blocked" },
  });
  const unresolved = await rejection(engine.resume(root));
  expect(unresolved.message).toContain("run has an uncertain effect; resolve it explicitly");
  expect(unresolved).toHaveProperty("code", "effect_uncertain");
  expect(
    (await rejection(engine.postEffect(resultFor(root, effect, "ok", "approve")))).message,
  ).toContain(`effect ${effect.id} is uncertain; use explicit recovery`);
  const confirmation = {
    ...resultFor(root, effect, "uncertain"),
    decision: "confirm" as const,
    value: "approve",
  };
  const confirmed = await engine.resolveUncertain(confirmation);
  expect(confirmed).toMatchObject({ status: "completed", output: { accepted: true } });
  expect(await rejection(engine.resolveUncertain(confirmation))).toHaveProperty(
    "code",
    "effect_not_uncertain",
  );
});

test("retrying an uncertain effect requests it again under a fence the old result cannot pass", async () => {
  const { engine, root, effect } = await reviewing();
  await engine.postEffect(resultFor(root, effect, "uncertain"));
  const again = waitingOn(
    await engine.resolveUncertain({ ...resultFor(root, effect, "uncertain"), decision: "retry" }),
  );
  expect(again).toMatchObject({ id: effect.id, status: "requested", fence: 2 });
  expect(
    (await rejection(engine.postEffect(resultFor(root, effect, "ok", "approve")))).message,
  ).toContain("stale fence 1; current fence is 2");
  expect(await engine.postEffect(resultFor(root, again, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
  });
});

test("a recovery hook that vetoes blocks the run before the recovered value is checked", async () => {
  const { engine, hooks, root, effect } = await reviewing();
  await engine.postEffect(resultFor(root, effect, "uncertain"));
  hooks.register(
    defineHook({
      id: "delivery.veto",
      version: "1.0.0",
      phase: "recovery",
      timeoutms: 1000,
      async run() {
        throw new Error("recovery vetoed");
      },
    }),
  );
  const resolution = {
    ...resultFor(root, effect, "uncertain"),
    decision: "confirm" as const,
    value: Number.NaN,
  };
  expect(await engine.resolveUncertain(resolution)).toMatchObject({
    status: "blocked",
    reason: "hook delivery.veto failed during recovery: recovery vetoed",
    run: { status: "blocked" },
  });
});

test("recovery runs its hook and extends an exhausted turn budget before the store checks the value", async () => {
  const { engine, store, hooks, root, effect } = await reviewing(
    defineProcess({ ...reviewProcess, maxturns: 1 }),
  );
  await engine.postEffect(resultFor(root, effect, "uncertain"));
  let recoveries = 0;
  hooks.register(
    defineHook({
      id: "delivery.recover",
      version: "1.0.0",
      phase: "recovery",
      timeoutms: 1000,
      async run() {
        recoveries += 1;
        return null;
      },
    }),
  );
  const resolution = {
    ...resultFor(root, effect, "uncertain"),
    decision: "confirm" as const,
    value: Number.NaN,
  };
  expect((await rejection(engine.resolveUncertain(resolution))).message).toBe(
    "effect.value: expected finite number",
  );
  expect(recoveries).toBe(1);
  expect(store.getRun(root)?.maxturns).toBe(2);
});

test("babysit waits for every breakpoint and resume needs an answer", async () => {
  const { engine } = newEngine();
  engine.register(approval);
  const started = await start(engine, approval.id);
  const root = started.run.id;
  expect(started).toMatchObject({
    status: "waiting",
    run: { status: "waiting_for_user" },
    effects: [{ key: "optional", kind: "breakpoint" }],
  });
  expect((await rejection(engine.resume(root))).message).toContain(
    `run ${root} requires a breakpoint response`,
  );
  expect(await engine.resume(root, { answer: "yes" })).toMatchObject({
    status: "waiting",
    effects: [{ key: "required" }],
  });
  expect(await engine.resume(root, { answer: "sure" })).toMatchObject({
    status: "completed",
    output: { optional: { answer: "yes" }, required: { answer: "sure" } },
  });
});

test("yolo approves optional breakpoints and still waits for required ones", async () => {
  const { engine } = newEngine();
  engine.register(approval);
  const started = await start(engine, approval.id, "yolo");
  expect(started).toMatchObject({ status: "waiting", effects: [{ key: "required" }] });
  expect(await engine.resume(started.run.id, { answer: "sure" })).toMatchObject({
    status: "completed",
    output: { optional: { approved: true, mode: "yolo" }, required: { answer: "sure" } },
  });
});

test("plan mode reports the first effect it would wait on without executing anything", async () => {
  const { engine, store, hooks } = newEngine();
  engine.register(approval);
  let hookCalls = 0;
  for (const phase of ["run_start", "before_advance"] as const) {
    hooks.register(
      defineHook({
        id: `count.${phase.replace("_", "-")}`,
        version: "1.0.0",
        phase,
        timeoutms: 1000,
        async run() {
          hookCalls += 1;
          return null;
        },
      }),
    );
  }
  const planned = await start(engine, approval.id, "plan");
  expect(planned).toMatchObject({
    status: "completed",
    output: {
      effects: [
        { key: "required", kind: "breakpoint", input: { question: "really?", required: true } },
      ],
    },
  });
  expect(store.listEffects(planned.run.id)).toEqual([]);
  expect(hookCalls).toBe(0);
});

test("a finite run blocks when its turn budget runs out and resume extends the budget", async () => {
  const { engine, root, effect } = await reviewing(
    defineProcess({ ...reviewProcess, maxturns: 1 }),
  );
  expect(await engine.postEffect(resultFor(root, effect, "ok", "approve"))).toMatchObject({
    status: "blocked",
    reason: "turn budget 1 exhausted",
  });
  expect(await engine.resume(root)).toMatchObject({
    status: "completed",
    output: { accepted: true },
  });
});

test("a forever run passes its turn budget without blocking or growing it", async () => {
  const { engine, root, effect } = await reviewing(
    defineProcess({ ...reviewProcess, maxturns: 1 }),
    "forever",
  );
  expect(await engine.postEffect(resultFor(root, effect, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
    run: { maxturns: 1 },
  });
});

test("replay blocks when the stored process source has changed", async () => {
  const { store, root } = await reviewing();
  const restarted = createEngine({ store, hooks: createHookRegistry(), modes });
  restarted.register(
    defineProcess({
      ...reviewProcess,
      async run() {
        return { accepted: false };
      },
    }),
  );
  expect(await restarted.advance(root)).toMatchObject({
    status: "blocked",
    reason: "process source changed during replay",
  });
});

test("a hook that fails while the process replays blocks the run instead of failing it", async () => {
  const { engine, hooks } = newEngine();
  engine.register(reviewProcess);
  hooks.register(
    defineHook({
      id: "delivery.gate",
      version: "1.0.0",
      phase: "effect_requested",
      timeoutms: 1000,
      async run() {
        throw new Error("gate closed");
      },
    }),
  );
  expect(await start(engine, reviewProcess.id, "babysit", { request: "ship" })).toMatchObject({
    status: "blocked",
    reason: "hook delivery.gate failed during effect_requested: gate closed",
    run: { status: "blocked" },
  });
});

test("parallel keeps at most maxconcurrency tasks requested and returns every result in request order", async () => {
  const { engine } = newEngine();
  engine.register(
    defineProcess({
      id: "delivery.fanout",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run(ctx) {
        const requests = ["a", "b", "c"].map((key) => ({ key, kind: "task" as const, input: key }));
        return { results: await ctx.parallel("fan", requests, 2) };
      },
    }),
  );
  const started = await start(engine, "delivery.fanout");
  const root = started.run.id;
  expect(started).toMatchObject({
    status: "waiting",
    effects: [{ key: "fan/a" }, { key: "fan/b" }],
  });
  const [a, b] = started.status === "waiting" ? started.effects : [];
  const next = await engine.postEffect(resultFor(root, b, "ok", "B"));
  expect(next).toMatchObject({ status: "waiting", effects: [{ key: "fan/a" }, { key: "fan/c" }] });
  const c = waitingOn(await engine.postEffect(resultFor(root, a, "ok", "A")));
  expect(await engine.postEffect(resultFor(root, c, "ok", "C"))).toMatchObject({
    status: "completed",
    output: { results: ["A", "B", "C"] },
  });
});

test("a sleep resolves once its deadline has passed and waits on a future deadline", async () => {
  const { engine } = newEngine();
  engine.register(
    defineProcess({
      id: "delivery.sleeper",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      async run(ctx, input: { until: string }) {
        await ctx.sleep("nap", input.until);
        return { woke: true };
      },
    }),
  );
  expect(
    await start(engine, "delivery.sleeper", "babysit", { until: "2000-01-01T00:00:00Z" }),
  ).toMatchObject({
    status: "completed",
    output: { woke: true },
  });
  expect(
    await start(engine, "delivery.sleeper", "babysit", { until: "2999-01-01T00:00:00+01:00" }),
  ).toMatchObject({
    status: "waiting",
    run: { status: "waiting_effect" },
    effects: [{ kind: "sleep", input: { until: "2998-12-31T23:00:00.000Z" } }],
  });
});

// starts the parent process; it then waits on the task its child subprocess requested.
async function delegating() {
  const { engine, store } = newEngine();
  engine.register(child);
  engine.register(parent);
  const started = await start(engine, parent.id);
  return { engine, store, root: started.run.id, effect: waitingOn(started) };
}

test("a parent waits on its subprocess and receives the child's output", async () => {
  const { engine, store, root, effect } = await delegating();
  expect(effect).toMatchObject({ key: "compile", input: { target: "app" } });
  expect(effect.runid).not.toBe(root);
  const done = await engine.postEffect(resultFor(root, effect, "ok", "artifact"));
  expect(done).toMatchObject({
    status: "completed",
    output: {
      child: {
        built: "artifact",
        parent: {
          runid: root,
          effectkey: "build",
          processid: "delivery.parent",
          processversion: "1.0.0",
          blueprintname: null,
          blueprintversion: null,
        },
      },
    },
  });
  expect(store.getRun(effect.runid)?.status).toBe("completed");
});

test("a failed or halted child resolves the parent's subprocess effect as an error", async () => {
  for (const [value, reason] of [
    ["crash", "compiler crashed"],
    ["skip", "nothing to build"],
  ] as const) {
    const { engine, store, root, effect } = await delegating();
    expect(await engine.postEffect(resultFor(root, effect, "ok", value))).toMatchObject({
      status: "failed",
      run: { status: "failed" },
    });
    expect(store.getEffectByKey(root, "build")).toMatchObject({
      status: "resolved_error",
      error: { childrunid: effect.runid, error: reason },
    });
  }
});

test("halting a root halts its children and fences out their late results", async () => {
  const { engine, store, root, effect } = await delegating();
  expect(await engine.halt(root, "stopped by user")).toMatchObject({
    status: "halted",
    reason: "stopped by user",
    run: { status: "halted" },
  });
  expect(store.getRun(effect.runid)?.status).toBe("halted");
  expect(
    (await rejection(engine.postEffect(resultFor(root, effect, "ok", "artifact")))).message,
  ).toContain("stale fence 1; current fence is 2");
});

test("a failed result hook blocks the run and resume retries only the failed delivery", async () => {
  const { engine, hooks, root, effect } = await reviewing();
  const calls = { audit: 0, notify: 0 };
  const hook = (id: "audit" | "notify", priority: number, fails: boolean) =>
    defineHook({
      id,
      version: "1.0.0",
      phase: "effect_resolved",
      priority,
      timeoutms: 1000,
      async run() {
        calls[id] += 1;
        if (fails && calls[id] === 1) throw new Error("mail down");
        return null;
      },
    });
  hooks.register(hook("audit", 1, false));
  hooks.register(hook("notify", 2, true));
  expect(await engine.postEffect(resultFor(root, effect, "ok", "approve"))).toMatchObject({
    status: "blocked",
    run: { status: "blocked" },
  });
  expect(await engine.resume(root)).toMatchObject({
    status: "completed",
    output: { accepted: true },
  });
  expect(calls).toEqual({ audit: 1, notify: 2 });
});

test("a run keeps the profile it was prepared with when profiles change later", async () => {
  const { engine, store } = newEngine();
  engine.register(
    defineProcess({
      id: "delivery.profiled",
      version: "1.0.0",
      input: { type: "object" },
      output: { type: "object" },
      profiledefaults: { schema: 1, tools: { grep: true } },
      async run(ctx) {
        await ctx.task("wait", null);
        return { profile: ctx.profile };
      },
    }),
  );
  // the caller's profiles: the process defaults it is handed, patched by the user profile.
  const user: { version: number; document: JsonValue } = {
    version: 1,
    document: { schema: 1, instructions: ["be brief"] },
  };
  const defaults: JsonValue[] = [];
  const profile = (processDefaults: JsonValue): ProfileSnapshot => {
    defaults.push(processDefaults);
    return {
      effective: objectRecord(mergePatch(processDefaults, user.document), "profile"),
      userprofileversion: user.version,
      projectprofileversion: null,
    };
  };
  const request = {
    processid: "delivery.profiled",
    sessionid: null,
    mode: "babysit" as const,
    input: {},
    cwd: workspace,
  };
  const prepared = engine.prepare(request, profile);
  expect(store.listRuns()).toEqual([]);
  const started = await engine.start(prepared);
  user.version = 2;
  user.document = { schema: 1, instructions: ["be verbose"] };
  const done = await engine.postEffect(resultFor(started.run.id, waitingOn(started), "ok"));
  expect(done).toMatchObject({
    status: "completed",
    output: { profile: { schema: 1, instructions: ["be brief"], tools: { grep: true } } },
    run: { userprofileversion: 1, projectprofileversion: null },
  });
  expect(defaults).toEqual([{ schema: 1, tools: { grep: true } }]);
});

import { afterEach, expect, test } from "bun:test";
import { workspace } from "../../test-workspace.ts";
import { defineprocess, omnipotencedbpath } from "./contracts.ts";
import type { jsonvalue, orchestrationmode } from "./contracts.ts";
import { orchestrationengine } from "./engine.ts";
import type { advanceresult, enginepost } from "./engine.ts";
import { definehook } from "./hooks.ts";
import { profileservice } from "./profiles.ts";
import { orchestrationstore } from "./store.ts";
import type { effectrecord } from "./store.ts";

const opened: orchestrationstore[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

function newengine(): orchestrationengine {
  const store = new orchestrationstore(omnipotencedbpath());
  opened.push(store);
  return new orchestrationengine(store);
}

function start(
  engine: orchestrationengine,
  processid: string,
  mode: orchestrationmode = "babysit",
  input: jsonvalue = {},
) {
  return engine.start({ processid, sessionid: null, mode, input });
}

function waitingon(result: advanceresult): effectrecord {
  if (result.status !== "waiting") throw new Error(`expected a waiting run, got ${result.status}`);
  return result.effects[0];
}

function resultfor(
  rootrunid: string,
  effect: effectrecord,
  status: enginepost["status"],
  value: jsonvalue = null,
): enginepost {
  return {
    rootrunid,
    runid: effect.runid,
    effectid: effect.id,
    fence: effect.fence,
    inputhash: effect.inputhash,
    status,
    value,
  };
}

// the message a promise rejects with; a promise that resolves fails the test.
async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

// starts the review process; the run then waits on its one review task.
async function reviewing(definition = review, mode: orchestrationmode = "babysit") {
  const engine = newengine();
  engine.register(definition);
  const started = await start(engine, definition.id, mode, { request: "ship" });
  return { engine, started, root: started.run.id, effect: waitingon(started) };
}

// asks for one review task and reports whether the reviewer approved.
const review = defineprocess({
  id: "delivery.review",
  version: "1.0.0",
  input: { type: "object", required: ["request"], properties: { request: { type: "string" } } },
  output: { type: "object", required: ["accepted"], properties: { accepted: { type: "boolean" } } },
  async run(ctx, input: { request: string }) {
    const verdict = await ctx.task("review", { request: input.request });
    return { accepted: verdict === "approve" };
  },
});

const approval = defineprocess({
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

const child = defineprocess({
  id: "delivery.child",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(ctx, input: jsonvalue) {
    const built = await ctx.task("compile", input);
    if (built === "crash") throw new Error("compiler crashed");
    if (built === "skip") ctx.halt("nothing to build");
    return { built, parent: ctx.parent };
  },
});

const parent = defineprocess({
  id: "delivery.parent",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(ctx) {
    return { child: await ctx.subprocess("build", "delivery.child", { target: "app" }) };
  },
});

test("a run resolves the highest active process version unless a version is requested", () => {
  const engine = newengine();
  engine.register(defineprocess({ ...review, version: "1.2.0" }));
  engine.register(defineprocess({ ...review, version: "1.10.0" }));
  engine.register(defineprocess({ ...review, version: "1.11.0", active: false }));
  expect(engine.resolveprocess("delivery.review").version).toBe("1.10.0");
  expect(engine.resolveprocess("delivery.review", "1.2.0").version).toBe("1.2.0");
  expect(() => engine.resolveprocess("delivery.missing")).toThrow(
    "process delivery.missing is not registered",
  );
});

test("start refuses input that breaks the process schema, or an unsupported mode, before storing a run", async () => {
  const engine = newengine();
  engine.register(review);
  expect(await rejection(start(engine, review.id, "babysit", { request: 3 }))).toContain(
    "run.input.request: expected string",
  );
  expect(
    await rejection(start(engine, review.id, "turbo" as orchestrationmode, { request: "ship" })),
  ).toContain("unsupported orchestration mode turbo");
  expect(engine.store.listruns()).toEqual([]);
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
  expect(await engine.posteffect(resultfor(root, effect, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
    run: { status: "completed", leaseowner: null },
  });
});

test("an error or cancelled result reaches the process as an effect failure", async () => {
  const engine = newengine();
  engine.register(
    defineprocess({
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
    const post = { ...resultfor(started.run.id, waitingon(started), outcome.status), ...outcome };
    expect(await engine.posteffect(post)).toMatchObject({
      status: "completed",
      output: { caught: "effectexecutionerror" },
    });
  }
});

test("a process output that breaks the output schema fails the run", async () => {
  const engine = newengine();
  engine.register(
    defineprocess({
      ...review,
      async run() {
        return { accepted: "yes" };
      },
    }),
  );
  expect(await start(engine, review.id, "babysit", { request: "ship" })).toMatchObject({
    status: "failed",
    error: "process.output.accepted: expected boolean",
    run: { status: "failed" },
  });
});

test("posting the same result again reports a duplicate and changes nothing", async () => {
  const { engine, root, effect } = await reviewing();
  const post = resultfor(root, effect, "ok", "approve");
  const done = await engine.posteffect(post);
  const resolved = engine.store.geteffect(effect.runid, effect.id);
  expect(await engine.commiteffect(post)).toMatchObject({
    status: "duplicate",
    run: { status: "completed", output: { accepted: true }, turns: done.run.turns },
  });
  expect(engine.store.geteffect(effect.runid, effect.id)).toEqual(resolved);
});

test("an engine cannot advance a run while another engine holds its lease", async () => {
  const holder = newengine();
  const rival = newengine();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holder.register(
    defineprocess({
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
    expect(await rejection(rival.advance("run-1"))).toContain(
      "run run-1 is leased by another engine",
    );
  } finally {
    release.resolve();
  }
  expect(await running).toMatchObject({ status: "completed" });
  expect(await rival.advance("run-1")).toMatchObject({ status: "completed" });
});

test("an uncertain result blocks the run until it is confirmed explicitly", async () => {
  const { engine, root, effect } = await reviewing();
  expect(await engine.posteffect(resultfor(root, effect, "uncertain"))).toMatchObject({
    status: "blocked",
    run: { status: "blocked" },
  });
  expect(await rejection(engine.resume(root))).toContain(
    "run has an uncertain effect; resolve it explicitly",
  );
  expect(await rejection(engine.posteffect(resultfor(root, effect, "ok", "approve")))).toContain(
    `effect ${effect.id} is uncertain; use explicit recovery`,
  );
  const confirmed = await engine.resolveuncertain({
    ...resultfor(root, effect, "uncertain"),
    decision: "confirm",
    value: "approve",
  });
  expect(confirmed).toMatchObject({ status: "completed", output: { accepted: true } });
});

test("retrying an uncertain effect requests it again under a fence the old result cannot pass", async () => {
  const { engine, root, effect } = await reviewing();
  await engine.posteffect(resultfor(root, effect, "uncertain"));
  const again = waitingon(
    await engine.resolveuncertain({ ...resultfor(root, effect, "uncertain"), decision: "retry" }),
  );
  expect(again).toMatchObject({ id: effect.id, status: "requested", fence: 2 });
  expect(await rejection(engine.posteffect(resultfor(root, effect, "ok", "approve")))).toContain(
    "stale fence 1; current fence is 2",
  );
  expect(await engine.posteffect(resultfor(root, again, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
  });
});

test("babysit waits for every breakpoint and resume needs an answer", async () => {
  const engine = newengine();
  engine.register(approval);
  const started = await start(engine, approval.id);
  const root = started.run.id;
  expect(started).toMatchObject({
    status: "waiting",
    run: { status: "waiting_for_user" },
    effects: [{ key: "optional", kind: "breakpoint" }],
  });
  expect(await rejection(engine.resume(root))).toContain(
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
  const engine = newengine();
  engine.register(approval);
  const started = await start(engine, approval.id, "yolo");
  expect(started).toMatchObject({ status: "waiting", effects: [{ key: "required" }] });
  expect(await engine.resume(started.run.id, { answer: "sure" })).toMatchObject({
    status: "completed",
    output: { optional: { approved: true, mode: "yolo" }, required: { answer: "sure" } },
  });
});

test("plan mode reports the first effect it would wait on without executing anything", async () => {
  const engine = newengine();
  engine.register(approval);
  let hookcalls = 0;
  for (const phase of ["run_start", "before_advance"] as const) {
    engine.hooks.register(
      definehook({
        id: `count.${phase.replace("_", "-")}`,
        version: "1.0.0",
        phase,
        timeoutms: 1000,
        async run() {
          hookcalls += 1;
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
  expect(engine.store.listeffects(planned.run.id)).toEqual([]);
  expect(hookcalls).toBe(0);
});

test("a finite run blocks when its turn budget runs out and resume extends the budget", async () => {
  const { engine, root, effect } = await reviewing(defineprocess({ ...review, maxturns: 1 }));
  expect(await engine.posteffect(resultfor(root, effect, "ok", "approve"))).toMatchObject({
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
    defineprocess({ ...review, maxturns: 1 }),
    "forever",
  );
  expect(await engine.posteffect(resultfor(root, effect, "ok", "approve"))).toMatchObject({
    status: "completed",
    output: { accepted: true },
    run: { maxturns: 1 },
  });
});

test("replay blocks when the stored process source has changed", async () => {
  const { engine, root } = await reviewing();
  const restarted = new orchestrationengine(engine.store);
  restarted.register(
    defineprocess({
      ...review,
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

test("parallel keeps at most maxconcurrency tasks requested and returns every result in request order", async () => {
  const engine = newengine();
  engine.register(
    defineprocess({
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
  const next = await engine.posteffect(resultfor(root, b, "ok", "B"));
  expect(next).toMatchObject({ status: "waiting", effects: [{ key: "fan/a" }, { key: "fan/c" }] });
  const c = waitingon(await engine.posteffect(resultfor(root, a, "ok", "A")));
  expect(await engine.posteffect(resultfor(root, c, "ok", "C"))).toMatchObject({
    status: "completed",
    output: { results: ["A", "B", "C"] },
  });
});

test("a sleep resolves once its deadline has passed and waits on a future deadline", async () => {
  const engine = newengine();
  engine.register(
    defineprocess({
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
  const engine = newengine();
  engine.register(child);
  engine.register(parent);
  const started = await start(engine, parent.id);
  return { engine, root: started.run.id, effect: waitingon(started) };
}

test("a parent waits on its subprocess and receives the child's output", async () => {
  const { engine, root, effect } = await delegating();
  expect(effect).toMatchObject({ key: "compile", input: { target: "app" } });
  expect(effect.runid).not.toBe(root);
  const done = await engine.posteffect(resultfor(root, effect, "ok", "artifact"));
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
  expect(engine.store.getrun(effect.runid)?.status).toBe("completed");
});

test("a failed or halted child resolves the parent's subprocess effect as an error", async () => {
  for (const [value, reason] of [
    ["crash", "compiler crashed"],
    ["skip", "nothing to build"],
  ] as const) {
    const { engine, root, effect } = await delegating();
    expect(await engine.posteffect(resultfor(root, effect, "ok", value))).toMatchObject({
      status: "failed",
      run: { status: "failed" },
    });
    expect(engine.store.geteffectbykey(root, "build")).toMatchObject({
      status: "resolved_error",
      error: { childrunid: effect.runid, error: reason },
    });
  }
});

test("halting a root halts its children and fences out their late results", async () => {
  const { engine, root, effect } = await delegating();
  expect(await engine.halt(root, "stopped by user")).toMatchObject({
    status: "halted",
    reason: "stopped by user",
    run: { status: "halted" },
  });
  expect(engine.store.getrun(effect.runid)?.status).toBe("halted");
  expect(await rejection(engine.posteffect(resultfor(root, effect, "ok", "artifact")))).toContain(
    "stale fence 1; current fence is 2",
  );
});

test("a failed result hook blocks the run and resume retries only the failed delivery", async () => {
  const { engine, root, effect } = await reviewing();
  const calls = { audit: 0, notify: 0 };
  const hook = (id: "audit" | "notify", priority: number, fails: boolean) =>
    definehook({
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
  engine.hooks.register(hook("audit", 1, false));
  engine.hooks.register(hook("notify", 2, true));
  expect(await engine.posteffect(resultfor(root, effect, "ok", "approve"))).toMatchObject({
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
  const engine = newengine();
  const profiles = new profileservice(engine.store);
  engine.register(
    defineprocess({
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
  profiles.write("user", "", { schema: 1, instructions: ["be brief"] });
  const request = {
    processid: "delivery.profiled",
    sessionid: null,
    mode: "babysit" as const,
    input: {},
    cwd: workspace,
  };
  const started = await engine.start(engine.prepare(request, profiles));
  profiles.write("user", "", { schema: 1, instructions: ["be verbose"] });
  const done = await engine.posteffect(resultfor(started.run.id, waitingon(started), "ok"));
  expect(done).toMatchObject({
    status: "completed",
    output: { profile: { schema: 1, instructions: ["be brief"], tools: { grep: true } } },
    run: { userprofileversion: 1, projectprofileversion: null },
  });
});

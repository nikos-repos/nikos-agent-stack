import { expect, jest, test } from "bun:test";
import { auditHook, kickoffHook } from "./fixtures.ts";
import { createHookRegistry } from "./hooks.ts";
import { defineHook } from "./schema.ts";

test("phase dispatch returns normalized hook results in priority then id order", async () => {
  const hooks = createHookRegistry();
  const firstStarted = Promise.withResolvers<undefined>();
  const releaseFirst = Promise.withResolvers<undefined>();
  const started: string[] = [];
  for (const [id, priority] of [
    ["zeta", 100],
    ["first", 10],
    ["alpha", undefined],
  ] as const) {
    hooks.register(
      defineHook({
        id,
        version: "1.0.0",
        phase: "run_start",
        priority,
        timeoutms: 60_000,
        async run(input) {
          started.push(id);
          if (id === "first") {
            firstStarted.resolve(undefined);
            await releaseFirst.promise;
          }
          return { id, input };
        },
      }),
    );
  }
  const dispatch = hooks.dispatch("run_start", { project: "test" });
  await Promise.race([firstStarted.promise, dispatch]);
  const startedBeforeRelease = [...started];
  releaseFirst.resolve(undefined);
  const result = await dispatch;
  expect(startedBeforeRelease).toEqual(["first"]);
  expect(started).toEqual(["first", "alpha", "zeta"]);
  expect(result).toEqual([
    {
      hookid: "first",
      version: "1.0.0",
      phase: "run_start",
      output: { id: "first", input: { project: "test" } },
      durationms: expect.any(Number),
    },
    {
      hookid: "alpha",
      version: "1.0.0",
      phase: "run_start",
      output: { id: "alpha", input: { project: "test" } },
      durationms: expect.any(Number),
    },
    {
      hookid: "zeta",
      version: "1.0.0",
      phase: "run_start",
      output: { id: "zeta", input: { project: "test" } },
      durationms: expect.any(Number),
    },
  ]);
});

test("a hook version cannot be registered twice and callers can invoke a pinned older version", async () => {
  const hooks = createHookRegistry();
  const first = defineHook({
    id: "review",
    version: "1.0.0",
    phase: "recovery",
    timeoutms: 60_000,
    async run() {
      return "first version";
    },
  });
  hooks.register(first);
  expect(() => hooks.register(first)).toThrow(/review is already registered/u);
  hooks.register(
    defineHook({
      ...first,
      version: "2.0.0",
      async run() {
        return "second version";
      },
    }),
  );
  hooks.register(defineHook({ ...first, version: "3.0.0", active: false }));
  expect(hooks.resolve("review").version).toBe("2.0.0");
  expect(() => hooks.resolve("review", { version: "3.0.0" })).toThrow(
    "hook review is not registered",
  );
  expect(await hooks.dispatchOne("review", null, { version: "1.0.0" })).toMatchObject({
    hookid: "review",
    version: "1.0.0",
    output: "first version",
  });
});

test("an exact blueprint pin can resolve an inactive hook, but unscoped resolution rejects ambiguity", () => {
  const hooks = createHookRegistry();
  hooks.register(auditHook);
  hooks.register(
    defineHook({ ...auditHook, blueprint: { name: "pack", version: "2.0.0" }, active: false }),
  );
  hooks.register(defineHook({ ...auditHook, blueprint: undefined, active: false }));

  expect(hooks.resolve("pack.audit", { blueprintversion: "9.0.0" }).blueprint).toEqual({
    name: "pack",
    version: "1.0.0",
  });
  expect(() => hooks.resolve("pack.audit", { blueprintname: "pack" })).toThrow(
    "hook pack.audit is not registered",
  );
  expect(() =>
    hooks.resolve("pack.audit", { blueprintname: null, blueprintversion: "1.0.0" }),
  ).toThrow("hook pack.audit is not registered");
  const outside = hooks.resolve("pack.audit", { blueprintname: null, blueprintversion: null });
  expect(outside.blueprint).toBeUndefined();
  expect(outside.active).toBe(false);
  expect(
    hooks.resolve("pack.audit", { blueprintname: "pack", blueprintversion: "2.0.0" }),
  ).toMatchObject({
    blueprint: { name: "pack", version: "2.0.0" },
    active: false,
  });

  hooks.register(defineHook({ ...auditHook, blueprint: { name: "other", version: "1.0.0" } }));
  expect(() => hooks.resolve("pack.audit")).toThrow(
    "hook pack.audit@1.0.0 is ambiguous across blueprints",
  );
});

test("phase listing and dispatch distinguish active hooks, pinned blueprint hooks, and unscoped hooks", async () => {
  const hooks = createHookRegistry();
  hooks.register(kickoffHook);
  hooks.register(
    defineHook({ ...auditHook, id: "delivery.audit", blueprint: undefined, priority: 10 }),
  );
  hooks.register(defineHook({ ...auditHook, active: false }));
  hooks.register(defineHook({ ...auditHook, blueprint: { name: "pack", version: "2.0.0" } }));

  expect(hooks.list().map((hook) => hook.id)).toEqual([
    "delivery.audit",
    "delivery.kickoff",
    "pack.audit",
  ]);
  expect(hooks.list("effect_resolved").map((hook) => hook.id)).toEqual([
    "delivery.audit",
    "pack.audit",
  ]);
  expect(
    hooks.listFor("effect_resolved").map((hook) => [hook.id, hook.blueprint?.version ?? null]),
  ).toEqual([
    ["delivery.audit", null],
    ["pack.audit", "2.0.0"],
  ]);
  expect(
    hooks
      .listFor("effect_resolved", { name: "pack", version: "1.0.0" })
      .map((hook) => [hook.id, hook.blueprint?.version ?? null]),
  ).toEqual([
    ["delivery.audit", null],
    ["pack.audit", "1.0.0"],
  ]);
  const pinned = await hooks.dispatch(
    "effect_resolved",
    { change: "deploy" },
    { name: "pack", version: "1.0.0" },
  );
  expect(pinned).toEqual([
    {
      hookid: "delivery.audit",
      version: "1.0.0",
      phase: "effect_resolved",
      output: { audited: { change: "deploy" } },
      durationms: expect.any(Number),
    },
    {
      hookid: "pack.audit",
      version: "1.0.0",
      phase: "effect_resolved",
      output: { audited: { change: "deploy" } },
      durationms: expect.any(Number),
    },
  ]);
  const outside = await hooks.dispatch("effect_resolved", { change: "deploy" }, null);
  expect(outside.map((result) => result.hookid)).toEqual(["delivery.audit"]);
});

test("dispatch normalizes input and output as JSON", async () => {
  const hooks = createHookRegistry();
  hooks.register(
    defineHook({
      ...kickoffHook,
      async run(input) {
        return { z: "last", a: Object.keys(input as object) };
      },
    }),
  );
  const input = { z: "last", a: "first" };
  const result = await hooks.dispatchOne("delivery.kickoff", input);
  expect(JSON.stringify(result.output)).toBe('{"a":["a","z"],"z":"last"}');
  expect(Object.keys(input)).toEqual(["z", "a"]);
});

test("a throwing hook stops phase dispatch with a typed failure", async () => {
  const hooks = createHookRegistry();
  hooks.register(
    defineHook({
      ...kickoffHook,
      async run() {
        throw new Error("policy unavailable");
      },
    }),
  );
  let laterRan = false;
  hooks.register(
    defineHook({
      ...kickoffHook,
      id: "delivery.later",
      async run() {
        laterRan = true;
        return null;
      },
    }),
  );
  const error = await hooks.dispatch("run_start", null).catch((error: unknown) => error);
  expect(error).toMatchObject({
    code: "hook_failed",
    hookId: "delivery.kickoff",
    phase: "run_start",
    message: "hook delivery.kickoff failed during run_start: policy unavailable",
  });
  expect(laterRan).toBe(false);
});

test("a timed-out hook receives an abort and dispatch identifies the failed hook", async () => {
  jest.useFakeTimers();
  try {
    const hooks = createHookRegistry();
    const pending = Promise.withResolvers<null>();
    let signal: AbortSignal | undefined;
    hooks.register(
      defineHook({
        id: "slow",
        version: "1.0.0",
        phase: "recovery",
        timeoutms: 10,
        run(_input, received) {
          signal = received;
          return pending.promise;
        },
      }),
    );
    const result = hooks.dispatchOne("slow", null).catch((error: unknown) => error);
    jest.advanceTimersByTime(10);
    const error = await result;
    expect(error).toMatchObject({
      code: "hook_failed",
      hookId: "slow",
      phase: "recovery",
      message: "hook slow timed out after 10ms during recovery",
    });
    expect(signal?.aborted).toBe(true);
    pending.resolve(null);
  } finally {
    jest.useRealTimers();
  }
});

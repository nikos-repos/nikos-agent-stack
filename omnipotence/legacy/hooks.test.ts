import { expect, jest, test } from "bun:test";
import { definehook } from "nikos-agent-stack/omnipotence";
import { hookdispatcherror, hookregistry } from "./hooks.ts";

test("phase dispatch returns normalized hook results in priority then id order", async () => {
  const hooks = new hookregistry();
  for (const [id, priority] of [
    ["zeta", 100],
    ["first", 10],
    ["alpha", undefined],
  ] as const) {
    hooks.register(
      definehook({
        id,
        version: "1.0.0",
        phase: "run_start",
        priority,
        timeoutms: 60_000,
        async run(input) {
          return { id, input };
        },
      }),
    );
  }
  const result = await hooks.dispatch("run_start", { project: "test" });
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
  const hooks = new hookregistry();
  const first = definehook({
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
    definehook({
      ...first,
      version: "2.0.0",
      async run() {
        return "second version";
      },
    }),
  );
  expect(await hooks.dispatchone("review", null, { version: "1.0.0" })).toMatchObject({
    hookid: "review",
    version: "1.0.0",
    output: "first version",
  });
});

test("a timed-out hook receives an abort and dispatch identifies the failed hook", async () => {
  jest.useFakeTimers();
  try {
    const hooks = new hookregistry();
    const pending = Promise.withResolvers<null>();
    let signal: AbortSignal | undefined;
    hooks.register(
      definehook({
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
    const result = hooks.dispatchone("slow", null).catch((error: unknown) => error);
    jest.advanceTimersByTime(10);
    const error = await result;
    expect(error).toBeInstanceOf(hookdispatcherror);
    expect(error).toMatchObject({
      hookid: "slow",
      phase: "recovery",
      message: expect.stringMatching(/timed out/u),
    });
    expect(signal?.aborted).toBe(true);
    pending.resolve(null);
  } finally {
    jest.useRealTimers();
  }
});

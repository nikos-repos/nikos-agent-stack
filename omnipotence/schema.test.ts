import { expect, test } from "bun:test";
import type { HookInput, JsonSchema, ProcessInput } from "./contract.ts";
import {
  assertValid,
  compareVersions,
  defineHook,
  defineProcess,
  jsonValueOf,
  mergePatch,
} from "./schema.ts";

// the error class decides the CLI exit code (TypeError is a validation error), so verdicts carry it.
function verdict(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return "accepted";
}

const valid: ProcessInput = {
  id: "delivery.review",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run() {
    return {};
  },
};

test("defineProcess refuses an invalid identity, budget or schema before it can be registered", () => {
  const cases: [Partial<ProcessInput>, string][] = [
    [{ id: "Delivery.review" }, "TypeError: process.id: expected lowercase dotted identifier"],
    [{ version: "1.0" }, "TypeError: process.version: expected semantic version"],
    [{ maxturns: 0 }, "TypeError: process.maxturns: expected integer from 1 to 10000"],
    [{ sourcehash: "abc" }, "TypeError: process.sourcehash: expected sha256"],
    [
      { input: JSON.parse('{"type":"object","Required":[]}') as JsonSchema },
      "TypeError: process.input.Required: unknown schema field; did you mean required?",
    ],
    [
      { input: { type: "object", required: ["request"] } },
      "TypeError: process.input.required: missing property request",
    ],
    [{ output: { type: "string", min: 3, max: 1 } }, "TypeError: process.output: min exceeds max"],
    [
      { output: { type: ["string", "string"] } },
      "TypeError: process.output.type: expected unique type array",
    ],
  ];
  for (const [change, message] of cases) {
    expect(verdict(() => defineProcess({ ...valid, ...change }))).toStartWith(message);
  }
});

test("assertValid names the first field a value breaks", () => {
  const schema: JsonSchema = {
    type: "object",
    required: ["mode"],
    additionalproperties: false,
    properties: {
      mode: { enum: ["fast", "safe"] },
      tags: { type: "array", max: 2, items: { type: "string", pattern: "^[a-z]+$" } },
      limit: { type: ["integer", "null"] },
    },
  };
  const cases: [unknown, string][] = [
    [{}, "TypeError: input.mode: required field"],
    [{ mode: "slow" }, 'TypeError: input.mode: expected one of "fast", "safe"'],
    [{ mode: "fast", extra: 1 }, "TypeError: input.extra: unknown field"],
    [{ mode: "fast", tags: ["a", "B"] }, "TypeError: input.tags[1]: expected pattern ^[a-z]+$"],
    [{ mode: "fast", tags: ["a", "b", "c"] }, "TypeError: input.tags: expected at most 2 items"],
    [{ mode: "fast", limit: 1.5 }, "TypeError: input.limit: expected one of types integer, null"],
    [{ mode: "safe", tags: ["ok"], limit: null }, "accepted"],
  ];
  for (const [value, message] of cases) {
    expect(verdict(() => assertValid(schema, value, "input"))).toBe(message);
  }
});

test("jsonValueOf refuses values that would not survive storage and says where", () => {
  const sparse: number[] = [];
  sparse[0] = 1;
  sparse[2] = 3;
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: [unknown, string][] = [
    [sparse, "TypeError: value[1]: expected own array element"],
    [{ when: new Date(0) }, "TypeError: value.when: expected plain object"],
    [{ outer: cyclic }, "TypeError: value.outer.self: cyclic value"],
    [{ missing: undefined }, "TypeError: value.missing: expected json value"],
  ];
  for (const [value, message] of cases) {
    expect(verdict(() => jsonValueOf(value))).toBe(message);
  }
});

test("compareVersions orders numeric parts and prereleases by semantic version precedence", () => {
  const versions = [
    "1.10.0",
    "1.0.0",
    "1.0.0-rc.1",
    "1.9.0",
    "1.0.0-beta.11",
    "1.0.0-alpha.beta",
    "1.0.0-beta.2",
    "1.0.0-alpha",
    "1.0.0-beta",
    "1.0.0-alpha.1",
  ];
  expect(versions.sort(compareVersions)).toEqual([
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.9.0",
    "1.10.0",
  ]);
});

test("defineHook refuses a hook that gives no timeout", () => {
  // a blueprint module's export is untyped, so a hook can reach defineHook without a timeout.
  const untimed = {
    id: "pack.ping",
    version: "1.0.0",
    phase: "run_start",
    async run() {
      return "pong";
    },
  } as unknown as HookInput;
  expect(verdict(() => defineHook(untimed))).toBe(
    "TypeError: hook.timeoutms: expected integer from 1 to 60000",
  );
});

test("a merge patch key named __proto__ stays data and never reaches the object prototype", () => {
  const merged = mergePatch({ schema: 1 }, JSON.parse('{"__proto__": {"polluted": true}}'));
  expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
  expect(Object.hasOwn(merged as object, "__proto__")).toBe(true);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

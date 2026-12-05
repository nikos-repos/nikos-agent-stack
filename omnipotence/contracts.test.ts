import { expect, test } from "bun:test";
import { assertvalid, compareversions, defineprocess, jsonvalueof } from "./contracts.ts";
import type { jsonschema, processinput } from "./contracts.ts";

// the error class decides the CLI exit code (TypeError is a validation error), so verdicts carry it.
function verdict(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return "accepted";
}

const valid: processinput = {
  id: "delivery.review",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run() {
    return {};
  },
};

test("defineprocess refuses an invalid identity, budget or schema before it can be registered", () => {
  const cases: [Partial<processinput>, string][] = [
    [{ id: "Delivery.review" }, "TypeError: process.id: expected lowercase dotted identifier"],
    [{ version: "1.0" }, "TypeError: process.version: expected semantic version"],
    [{ maxturns: 0 }, "TypeError: process.maxturns: expected integer from 1 to 10000"],
    [{ sourcehash: "abc" }, "TypeError: process.sourcehash: expected sha256"],
    [
      { input: JSON.parse('{"type":"object","Required":[]}') as jsonschema },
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
    expect(verdict(() => defineprocess({ ...valid, ...change }))).toStartWith(message);
  }
});

test("assertvalid names the first field a value breaks", () => {
  const schema: jsonschema = {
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
    expect(verdict(() => assertvalid(schema, value, "input"))).toBe(message);
  }
});

test("jsonvalueof refuses values that would not survive storage and says where", () => {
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
    expect(verdict(() => jsonvalueof(value))).toBe(message);
  }
});

test("compareversions orders numeric parts and prereleases by semantic version precedence", () => {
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
  expect(versions.sort(compareversions)).toEqual([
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

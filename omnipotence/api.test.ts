import { expect, test } from "bun:test";
import { assertValid, defineProcess, jsonValueOf, stableJson } from "nikos-agent-stack/omnipotence";

test("the authoring API defaults to 64 turns and rejects input forbidden by the process schema", () => {
  const process = defineProcess({
    id: "review.submit",
    version: "1.0.0",
    input: { type: "object", properties: { request: { type: "string" } }, required: ["request"] },
    output: { type: "null" },
    async run() {
      return null;
    },
  });
  expect(process.maxturns).toBe(64);
  expect(() => assertValid(process.input, { request: 4 })).toThrow(TypeError);
});

test("the authoring API returns JSON values and deterministic JSON text", () => {
  expect(stableJson({ z: [{ b: 2, a: 1 }], a: null })).toBe('{"a":null,"z":[{"a":1,"b":2}]}');
  expect(jsonValueOf({ items: [true, 1, null] })).toEqual({ items: [true, 1, null] });
});

import { hookPhases } from "./contract.ts";
import type {
  HookDefinition,
  HookInput,
  JsonSchema,
  JsonType,
  JsonValue,
  ProcessDefinition,
  ProcessInput,
  ValidationIssue,
} from "./contract.ts";

const processIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/;
const effectKeyPattern = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const allowedSchemaFields: Record<string, true> = {
  type: true,
  enum: true,
  min: true,
  max: true,
  pattern: true,
  items: true,
  properties: true,
  required: true,
  additionalproperties: true,
};
const allowedSchemaTypes: Record<string, true> = {
  null: true,
  boolean: true,
  number: true,
  integer: true,
  string: true,
  array: true,
  object: true,
};
const terminalRunStatuses: Record<string, true> = { completed: true, failed: true, halted: true };

// a finished run never advances again. the single spelling of that rule.
export function isTerminal(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && Object.hasOwn(terminalRunStatuses, status);
}

function schemaFieldHint(key: string): string {
  const fields = Object.keys(allowedSchemaFields);
  const lower = key.toLowerCase();
  const meant = fields.find((field) => field === lower);
  const suffix = ` (accepted: ${fields.join(", ")})`;
  return meant ? `; did you mean ${meant}?${suffix}` : suffix;
}

function pathFor(parent: string, key: string): string {
  return /^[a-z_][a-z0-9_]*$/i.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function issue(path: string, message: string): ValidationIssue[] {
  return [{ path, message }];
}

function validateType(
  schema: JsonSchema,
  type: JsonType,
  value: unknown,
  path: string,
): ValidationIssue[] {
  switch (type) {
    case "null":
      return value === null ? [] : issue(path, "expected null");
    case "boolean":
      return typeof value === "boolean" ? [] : issue(path, "expected boolean");
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value))
        return issue(path, "expected finite number");
      if (type === "integer" && !Number.isInteger(value)) return issue(path, "expected integer");
      if (schema.min !== undefined && value < schema.min)
        return issue(path, `expected value at least ${schema.min}`);
      if (schema.max !== undefined && value > schema.max)
        return issue(path, `expected value at most ${schema.max}`);
      return [];
    }
    case "string": {
      if (typeof value !== "string") return issue(path, "expected string");
      if (schema.min !== undefined && value.length < schema.min) {
        return issue(path, `expected at least ${schema.min} characters`);
      }
      if (schema.max !== undefined && value.length > schema.max) {
        return issue(path, `expected at most ${schema.max} characters`);
      }
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
        return issue(path, `expected pattern ${schema.pattern}`);
      }
      return [];
    }
    case "array": {
      if (!Array.isArray(value)) return issue(path, "expected array");
      if (schema.min !== undefined && value.length < schema.min)
        return issue(path, `expected at least ${schema.min} items`);
      if (schema.max !== undefined && value.length > schema.max)
        return issue(path, `expected at most ${schema.max} items`);
      if (schema.items === undefined) return [];
      const issues: ValidationIssue[] = [];
      for (let index = 0; index < value.length; index++) {
        issues.push(...validate(schema.items, value[index], `${path}[${index}]`));
      }
      return issues;
    }
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return issue(path, "expected object");
      const record = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      const issues: ValidationIssue[] = [];
      for (const required of schema.required ?? []) {
        if (!Object.hasOwn(record, required)) {
          issues.push({ path: pathFor(path, required), message: "required field" });
        }
      }
      for (const [key, entry] of Object.entries(record)) {
        const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
        if (!property) {
          if (schema.additionalproperties === false)
            issues.push({ path: pathFor(path, key), message: "unknown field" });
          continue;
        }
        issues.push(...validate(property, entry, pathFor(path, key)));
      }
      return issues;
    }
  }
}

export function validate(schema: JsonSchema, value: unknown, path = "value"): ValidationIssue[] {
  if (schema.enum && !schema.enum.some((entry) => entry === value)) {
    return issue(
      path,
      `expected one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}`,
    );
  }

  const types = schema.type;
  if (types === undefined) return [];
  if (typeof types === "string") return validateType(schema, types, value, path);
  for (const type of types) {
    if (validateType(schema, type, value, path).length === 0) return [];
  }
  return issue(path, `expected one of types ${types.join(", ")}`);
}

export function assertValid(schema: JsonSchema, value: unknown, path = "value"): void {
  const [first] = validate(schema, value, path);
  if (first) throw new TypeError(`${first.path}: ${first.message}`);
}

export function assertSchema(value: unknown, path = "schema"): asserts value is JsonSchema {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path}: expected schema`);
  }
  const schema = value as Record<string, unknown>;
  for (const key of Object.keys(schema)) {
    if (!Object.hasOwn(allowedSchemaFields, key)) {
      throw new TypeError(`${pathFor(path, key)}: unknown schema field${schemaFieldHint(key)}`);
    }
  }

  if (schema.type === undefined && schema.enum === undefined) {
    throw new TypeError(`${path}: expected type or enum`);
  }
  if (schema.type !== undefined) {
    if (typeof schema.type === "string") {
      if (!Object.hasOwn(allowedSchemaTypes, schema.type)) {
        throw new TypeError(`${path}.type: expected supported type`);
      }
    } else if (Array.isArray(schema.type)) {
      if (schema.type.length === 0) {
        throw new TypeError(`${path}.type: expected non-empty type array`);
      }
      const seen = new Set<string>();
      for (const type of schema.type) {
        if (typeof type !== "string" || !Object.hasOwn(allowedSchemaTypes, type)) {
          throw new TypeError(`${path}.type: expected supported type`);
        }
        if (seen.has(type)) throw new TypeError(`${path}.type: expected unique type array`);
        seen.add(type);
      }
    } else {
      throw new TypeError(`${path}.type: expected supported type`);
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      throw new TypeError(`${path}.enum: expected non-empty primitive array`);
    }
    for (const entry of schema.enum) {
      if (
        entry !== null &&
        typeof entry !== "string" &&
        typeof entry !== "boolean" &&
        (typeof entry !== "number" || !Number.isFinite(entry))
      ) {
        throw new TypeError(`${path}.enum: expected primitive values`);
      }
    }
  }
  for (const bound of ["min", "max"] as const) {
    const entry = schema[bound];
    if (
      entry !== undefined &&
      (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)
    ) {
      throw new TypeError(`${path}.${bound}: expected non-negative finite number`);
    }
  }
  if (typeof schema.min === "number" && typeof schema.max === "number" && schema.min > schema.max) {
    throw new TypeError(`${path}: min exceeds max`);
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") throw new TypeError(`${path}.pattern: expected string`);
    try {
      new RegExp(schema.pattern, "u");
    } catch {
      throw new TypeError(`${path}.pattern: invalid regular expression`);
    }
  }
  const arrayType =
    schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"));
  if (arrayType && schema.items !== undefined) {
    assertSchema(schema.items, `${path}.items`);
  }
  const objectType =
    schema.type === "object" || (Array.isArray(schema.type) && schema.type.includes("object"));
  if (objectType) {
    if (
      schema.additionalproperties !== undefined &&
      typeof schema.additionalproperties !== "boolean"
    ) {
      throw new TypeError(`${path}.additionalproperties: expected boolean`);
    }
    if (schema.properties !== undefined) {
      if (
        !schema.properties ||
        typeof schema.properties !== "object" ||
        Array.isArray(schema.properties)
      ) {
        throw new TypeError(`${path}.properties: expected schema map`);
      }
      for (const [key, entry] of Object.entries(schema.properties)) {
        assertSchema(entry, pathFor(`${path}.properties`, key));
      }
    }
    if (schema.required !== undefined) {
      if (
        !Array.isArray(schema.required) ||
        !schema.required.every((entry) => typeof entry === "string")
      ) {
        throw new TypeError(`${path}.required: expected string array`);
      }
      const properties =
        schema.properties &&
        typeof schema.properties === "object" &&
        !Array.isArray(schema.properties)
          ? schema.properties
          : {};
      for (const required of schema.required) {
        if (!Object.hasOwn(properties, required)) {
          throw new TypeError(`${path}.required: missing property ${required}`);
        }
      }
    }
  }
}

function normalizeJson(value: unknown, path: string, seen: WeakSet<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: expected finite number`);
    return value;
  }
  if (typeof value !== "object") throw new TypeError(`${path}: expected json value`);
  if (seen.has(value)) throw new TypeError(`${path}: cyclic value`);
  seen.add(value);

  if (Array.isArray(value)) {
    const array: JsonValue[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) {
        seen.delete(value);
        throw new TypeError(`${path}[${index}]: expected own array element`);
      }
      array.push(normalizeJson(value[index], `${path}[${index}]`, seen));
    }
    seen.delete(value);
    return array;
  }

  if (Object.getPrototypeOf(value) !== Object.prototype) {
    seen.delete(value);
    throw new TypeError(`${path}: expected plain object`);
  }

  const record: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = Reflect.get(value, key);
    Object.defineProperty(record, key, {
      value: normalizeJson(entry, pathFor(path, key), seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  seen.delete(value);
  return record;
}

export function jsonValueOf(value: unknown, path = "value"): JsonValue {
  return normalizeJson(value, path, new WeakSet<object>());
}

// the one shape guard for untrusted records. every module that reads a field off a
// decoded json document goes through these instead of re-deriving the same three checks.
export function objectRecord<T = JsonValue>(value: unknown, path: string): Record<string, T> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${path}: expected object`);
  return value as Record<string, T>;
}

export function stringField(record: Record<string, unknown>, field: string, path: string): string {
  const value = record[field];
  if (typeof value !== "string") throw new TypeError(`${path}.${field}: expected string`);
  return value;
}

export function numberField(record: Record<string, unknown>, field: string, path: string): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new TypeError(`${path}.${field}: expected number`);
  return value;
}

export function parseJson(text: string, path = "value"): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new TypeError(`${path}: invalid json — ${detail}`);
  }
  return jsonValueOf(parsed, path);
}

/** The profile document a run, blueprint or scope has before anything is set. A fresh object each call. */
export function emptyProfile(): JsonValue {
  return { schema: 1 };
}

export function stableJson(value: unknown): string {
  return JSON.stringify(jsonValueOf(value));
}

function setProperty(target: Record<string, JsonValue>, key: string, value: JsonValue): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

// RFC 7386 JSON merge patch: a null member deletes, an object merges, anything else replaces.
export function mergePatch(target: JsonValue, patch: JsonValue): JsonValue {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return jsonValueOf(patch);
  const output: Record<string, JsonValue> = {};
  if (target && typeof target === "object" && !Array.isArray(target)) {
    for (const [key, value] of Object.entries(target)) setProperty(output, key, jsonValueOf(value));
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete output[key];
      continue;
    }
    const current = Object.hasOwn(output, key) ? output[key] : null;
    setProperty(output, key, mergePatch(current ?? null, value));
  }
  return output;
}

function assertIdentifier(value: string, path: string): void {
  if (!processIdPattern.test(value))
    throw new TypeError(`${path}: expected lowercase dotted identifier`);
}

export function assertProcessId(value: string): void {
  assertIdentifier(value, "process.id");
}

export function assertVersion(value: string, path = "version"): void {
  if (!versionPattern.test(value)) throw new TypeError(`${path}: expected semantic version`);
}
export function compareVersions(left: string, right: string): number {
  assertVersion(left, "left");
  assertVersion(right, "right");

  const compareDecimal = (first: string, second: string): number => {
    const normalizedFirst = first.replace(/^0+(?=\d)/, "");
    const normalizedSecond = second.replace(/^0+(?=\d)/, "");
    return (
      normalizedFirst.length - normalizedSecond.length ||
      (normalizedFirst < normalizedSecond ? -1 : normalizedFirst > normalizedSecond ? 1 : 0)
    );
  };
  const compareIdentifier = (first: string, second: string): number => {
    const firstNumeric = /^\d+$/.test(first);
    const secondNumeric = /^\d+$/.test(second);
    if (firstNumeric && secondNumeric) return compareDecimal(first, second);
    if (firstNumeric !== secondNumeric) return firstNumeric ? -1 : 1;
    return first < second ? -1 : first > second ? 1 : 0;
  };
  const prerelease = (version: string): string[] => {
    const separator = version.indexOf("-");
    return separator === -1 ? [] : version.slice(separator + 1).split(".");
  };
  const leftCore = left.slice(0, !left.includes("-") ? undefined : left.indexOf("-")).split(".");
  const rightCore = right
    .slice(0, !right.includes("-") ? undefined : right.indexOf("-"))
    .split(".");
  for (let index = 0; index < leftCore.length; index += 1) {
    const comparison = compareDecimal(leftCore[index], rightCore[index]);
    if (comparison !== 0) return comparison;
  }

  const leftPrerelease = prerelease(left);
  const rightPrerelease = prerelease(right);
  if (leftPrerelease.length === 0 || rightPrerelease.length === 0) {
    return leftPrerelease.length === rightPrerelease.length
      ? 0
      : leftPrerelease.length === 0
        ? 1
        : -1;
  }
  for (let index = 0; index < Math.min(leftPrerelease.length, rightPrerelease.length); index += 1) {
    const comparison = compareIdentifier(leftPrerelease[index], rightPrerelease[index]);
    if (comparison !== 0) return comparison;
  }
  return leftPrerelease.length - rightPrerelease.length;
}

export function assertEffectKey(value: string): void {
  if (!effectKeyPattern.test(value))
    throw new TypeError("effect.key: expected lowercase stable key");
}

export function defineProcess<Input = unknown, Output = unknown>(
  definition: ProcessInput<Input, Output>,
): Readonly<ProcessDefinition<Input, Output>> {
  assertProcessId(definition.id);
  assertVersion(definition.version, "process.version");
  assertSchema(definition.input, "process.input");
  assertSchema(definition.output, "process.output");
  if (definition.blueprint) {
    assertIdentifier(definition.blueprint.name, "process.blueprint.name");
    assertVersion(definition.blueprint.version, "process.blueprint.version");
  }
  const maxturns = definition.maxturns ?? 64;
  if (!Number.isInteger(maxturns) || maxturns < 1 || maxturns > 10_000) {
    throw new TypeError("process.maxturns: expected integer from 1 to 10000");
  }
  if (typeof definition.run !== "function") throw new TypeError("process.run: expected function");
  const profiledefaults =
    definition.profiledefaults === undefined
      ? undefined
      : jsonValueOf(definition.profiledefaults, "process.profiledefaults");
  if (definition.sourcehash !== undefined && !/^[a-f0-9]{64}$/.test(definition.sourcehash)) {
    throw new TypeError("process.sourcehash: expected sha256");
  }
  return Object.freeze({
    ...definition,
    maxturns,
    active: definition.active ?? true,
    profiledefaults,
  });
}

export function defineHook(input: HookInput): Readonly<HookDefinition> {
  assertProcessId(input.id);
  assertVersion(input.version, "hook.version");
  if (!(hookPhases as readonly string[]).includes(input.phase))
    throw new TypeError(`hook.phase: unsupported phase ${input.phase}`);
  if (input.blueprint) {
    assertProcessId(input.blueprint.name);
    assertVersion(input.blueprint.version, "hook.blueprint.version");
  }
  const priority = input.priority ?? 100;
  if (!Number.isInteger(priority) || priority < -10_000 || priority > 10_000) {
    throw new TypeError("hook.priority: expected integer from -10000 to 10000");
  }
  if (!Number.isInteger(input.timeoutms) || input.timeoutms < 1 || input.timeoutms > 60_000) {
    throw new TypeError("hook.timeoutms: expected integer from 1 to 60000");
  }
  if (typeof input.run !== "function") throw new TypeError("hook.run: expected function");
  return Object.freeze({ ...input, priority, active: input.active ?? true });
}

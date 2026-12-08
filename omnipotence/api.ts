// Explicit exports keep internal helpers out of the versioned authoring API.
export { assertValid, defineHook, defineProcess, jsonValueOf, stableJson } from "./schema.ts";

export type {
  EffectKind,
  HookPhase,
  HookResult,
  JsonSchema,
  JsonValue,
  ParallelRequest,
  ProcessContext,
  ProcessParent,
} from "./contract.ts";

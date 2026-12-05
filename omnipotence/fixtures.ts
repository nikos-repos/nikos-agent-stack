// Synthetic values that cross module boundaries, so each consumer tests without running its producer.
// Ids and hashes are well-formed but synthetic, except `inputhash`: the sha-256 of the canonical input, as the
// store writes it. Nothing here touches disk or state.
import { createHash } from "node:crypto";
import { childRunPrefix } from "./contract.ts";
import type {
  EffectKind,
  EffectRecord,
  HookDefinition,
  JsonValue,
  ProcessDefinition,
  ProfileDocument,
  RunRecord,
  RunStatus,
} from "./contract.ts";
import { stableJson } from "./schema.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const createdat = "2026-01-15T09:00:00.000Z";
const updatedat = "2026-01-15T09:05:00.000Z";
const sessionid = "4c3a9f7e-2b1d-4e8a-9f60-5d7c1b2a3e4f";

export const profileDocument: ProfileDocument = {
  schema: 1,
  instructions: ["prefer small reviewed changes"],
  tools: { grep: true, bash: true },
  processes: { "delivery.review": { reviewers: 1 } },
  metadata: { team: "core" },
};

/** A plain-object definition of the shape `defineProcess` returns: one review task, then a verdict. */
export const reviewProcess: ProcessDefinition<{ request: string }, { accepted: boolean }> = {
  id: "delivery.review",
  version: "1.0.0",
  maxturns: 64,
  input: { type: "object", required: ["request"], properties: { request: { type: "string" } } },
  output: {
    type: "object",
    required: ["accepted"],
    properties: { accepted: { type: "boolean" } },
  },
  active: true,
  async run(context, input) {
    const verdict = await context.task("review", { request: input.request });
    return { accepted: verdict === "approve" };
  },
};

function run(id: string, status: RunStatus, fields: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    sessionid,
    processid: reviewProcess.id,
    processversion: reviewProcess.version,
    processhash: sha256(`${reviewProcess.id}\n${reviewProcess.version}`),
    blueprintname: null,
    blueprintversion: null,
    profile: profileDocument,
    userprofileversion: 1,
    projectprofileversion: null,
    mode: "babysit",
    status,
    input: { request: "ship" },
    output: null,
    blockedreason: null,
    maxturns: 64,
    turns: 1,
    fence: 1,
    leaseowner: null,
    leaseepoch: 1,
    leaseexpiresat: null,
    createdat,
    updatedat,
    ...fields,
  };
}

const uncertainEffectId = "00000000-0000-4000-8000-00000000e006";

/** One root run per status. Terminal runs have released their session. */
export const runs: Record<RunStatus, RunRecord> = {
  created: run("00000000-0000-4000-8000-000000000001", "created", { turns: 0, leaseepoch: 0 }),
  running: run("00000000-0000-4000-8000-000000000002", "running", {
    leaseowner: "4242:9b2e4c1a-7d3f-4a5b-8c6d-1e2f3a4b5c6d",
    leaseepoch: 2,
    leaseexpiresat: Date.parse(updatedat) + 300_000,
  }),
  waiting_effect: run("00000000-0000-4000-8000-000000000003", "waiting_effect"),
  waiting_for_user: run("00000000-0000-4000-8000-000000000004", "waiting_for_user"),
  blocked: run("00000000-0000-4000-8000-000000000005", "blocked", {
    processid: "pack.main",
    blueprintname: "pack",
    blueprintversion: "1.0.0",
    blockedreason: `effect ${uncertainEffectId} outcome is uncertain`,
  }),
  completed: run("00000000-0000-4000-8000-000000000006", "completed", {
    sessionid: null,
    output: { accepted: true },
    turns: 2,
  }),
  failed: run("00000000-0000-4000-8000-000000000007", "failed", {
    sessionid: null,
    blockedreason: "compiler crashed",
  }),
  halted: run("00000000-0000-4000-8000-000000000008", "halted", {
    sessionid: null,
    blockedreason: "halted by user",
    fence: 2,
  }),
};

function effect(
  id: string,
  runid: string,
  key: string,
  kind: EffectKind,
  input: JsonValue,
  fields: Partial<EffectRecord> = {},
): EffectRecord {
  return {
    id,
    runid,
    key,
    kind,
    input,
    inputhash: sha256(stableJson(input)),
    status: "requested",
    fence: 1,
    value: null,
    dispatchingat: null,
    error: null,
    dispatchedat: null,
    createdat,
    updatedat: createdat,
    ...fields,
  };
}

const waiting = runs.waiting_effect.id;
const childInput = { target: "app" };

/** Every effect kind and status; `dispatching` is claimed for dispatch but its hidden turn is not yet acknowledged. */
export const effects = {
  requested: effect("00000000-0000-4000-8000-00000000e001", waiting, "review", "task", {
    request: "ship",
  }),
  dispatching: effect(
    "00000000-0000-4000-8000-00000000e002",
    waiting,
    "phase/build/compile",
    "task",
    { target: "app" },
    { dispatchingat: updatedat, updatedat },
  ),
  dispatched: effect(
    "00000000-0000-4000-8000-00000000e003",
    waiting,
    "phase/build/test",
    "task",
    { target: "app" },
    { dispatchedat: updatedat, updatedat },
  ),
  resolved: effect(
    "00000000-0000-4000-8000-00000000e004",
    runs.completed.id,
    "review",
    "task",
    { request: "ship" },
    { status: "resolved_ok", value: "approve", dispatchedat: createdat, updatedat },
  ),
  failed: effect(
    "00000000-0000-4000-8000-00000000e005",
    runs.failed.id,
    "compile",
    "task",
    { target: "app" },
    {
      status: "resolved_error",
      error: { message: "compiler crashed" },
      dispatchedat: createdat,
      updatedat,
    },
  ),
  uncertain: effect(
    uncertainEffectId,
    runs.blocked.id,
    "deploy",
    "task",
    { target: "staging" },
    {
      status: "uncertain",
      error: { message: "session restarted after effect dispatch" },
      dispatchedat: createdat,
      updatedat,
    },
  ),
  cancelled: effect(
    "00000000-0000-4000-8000-00000000e007",
    runs.halted.id,
    "review",
    "task",
    { request: "ship" },
    { status: "cancelled", fence: 2, updatedat },
  ),
  parallel: effect("00000000-0000-4000-8000-00000000e008", waiting, "checks", "parallel", {
    maxconcurrency: 2,
    requests: [
      { key: "lint", kind: "task", input: {} },
      { key: "test", kind: "task", input: {} },
    ],
  }),
  subprocess: effect(
    "00000000-0000-4000-8000-00000000e009",
    runs.completed.id,
    "build",
    "subprocess",
    {
      processid: "delivery.child",
      processversion: "1.0.0",
      blueprintname: null,
      blueprintversion: null,
      input: childInput,
      childrunid: `${childRunPrefix}${sha256(stableJson(childInput)).slice(0, 32)}`,
    },
    { status: "resolved_ok", value: { built: "app" }, updatedat },
  ),
  sleep: effect(
    "00000000-0000-4000-8000-00000000e00a",
    waiting,
    "cooldown",
    "sleep",
    { until: "2026-01-15T10:00:00.000Z" },
    { dispatchedat: updatedat, updatedat },
  ),
  breakpoint: effect(
    "00000000-0000-4000-8000-00000000e00b",
    runs.waiting_for_user.id,
    "approve",
    "breakpoint",
    { question: "ship?", required: true },
  ),
  hook: effect(
    "00000000-0000-4000-8000-00000000e00c",
    runs.blocked.id,
    "audit",
    "hook",
    {
      hookid: "pack.audit",
      hookversion: "1.0.0",
      blueprintname: "pack",
      blueprintversion: "1.0.0",
      input: { change: "deploy" },
    },
    { status: "resolved_ok", value: { audited: { change: "deploy" } }, updatedat },
  ),
} satisfies Record<string, EffectRecord>;

/** Package files a blueprint test writes to disk; `blueprintManifest.files` holds their sha-256. */
export const blueprintSources: Readonly<Record<string, string>> = {
  "processes/main.js": `export default {
  id: "pack.main",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(context, input) {
    return { done: await context.task("work", input) };
  },
};
`,
  "hooks/audit.js": `export default {
  id: "pack.audit",
  version: "1.0.0",
  phase: "effect_resolved",
  timeoutms: 1000,
  async run(input) {
    return { audited: input };
  },
};
`,
};

export const blueprintManifest: Record<string, JsonValue> = {
  schema: 1,
  name: "pack",
  version: "1.0.0",
  engine: ">=1.0.0",
  processes: [{ id: "pack.main", entry: "processes/main.js" }],
  hooks: [{ id: "pack.audit", entry: "hooks/audit.js" }],
  files: Object.fromEntries(
    Object.entries(blueprintSources).map(([path, source]) => [path, sha256(source)]),
  ),
  config: { color: "red" },
  profile: { schema: 1, instructions: ["pack instructions"] },
  migrations: [{ from: "0.9.0", patch: { color: null } }],
};

/** The hook `blueprintManifest` loads as: scoped to its blueprint, run after each effect resolves. */
export const auditHook: Readonly<HookDefinition> = {
  id: "pack.audit",
  version: "1.0.0",
  phase: "effect_resolved",
  priority: 100,
  timeoutms: 1_000,
  blueprint: { name: "pack", version: "1.0.0" },
  active: true,
  async run(input) {
    return { audited: input };
  },
};

/** A hook outside every blueprint, run when any run starts. */
export const kickoffHook: Readonly<HookDefinition> = {
  id: "delivery.kickoff",
  version: "1.0.0",
  phase: "run_start",
  priority: 10,
  timeoutms: 5_000,
  active: true,
  async run(input) {
    return { started: input };
  },
};

import { expect, jest, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, join } from "node:path";
import { decideStop } from "../stop-slot.ts";
import type { StopEvent } from "../stop-slot.ts";
import { workspace } from "../test-workspace.ts";
import { createBlueprints } from "./blueprints.ts";
import omnipotence from "./index.ts";
import { createStore } from "./store/index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type Context = Parameters<Command>[1];
type Hook = (event: unknown, context: Context) => void | Promise<void>;
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

function host(id = "review-session", onSend?: () => void) {
  const hooks = new Map<string, Hook>();
  const commands = new Map<string, Command>();
  const tools = new Map<string, Tool>();
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const statuses: [string, string][] = [];
  const notifications: [string, string][] = [];
  const context = {
    cwd: workspace,
    hasUI: true,
    sessionManager: { getSessionId: () => id },
    ui: {
      setStatus(key: string, text: string) {
        statuses.push([key, text]);
      },
      notify(text: string, level: string) {
        notifications.push([text, level]);
      },
    },
  } as Context;
  omnipotence({
    on(name: string, handler: Hook) {
      hooks.set(name, handler);
    },
    registerCommand(name: string, command: { handler: Command }) {
      commands.set(name, command.handler);
    },
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
    sendMessage(...args: Parameters<ExtensionAPI["sendMessage"]>) {
      onSend?.();
      messages.push(args);
    },
    appendEntry() {},
  } as unknown as ExtensionAPI);
  const emit = (name: string) => hooks.get(name)!({ type: name }, context);
  return {
    hooks,
    commands,
    tools,
    messages,
    statuses,
    notifications,
    stop: (event: StopEvent = {}) =>
      decideStop(event, { cwd: workspace, sessionId: id }, (_owner, error) => {
        throw error;
      }),
    emit,
    command: (name: string, args = "") => commands.get(name)!(args, context),
    post: (params: object) =>
      tools.get("omnipotence_result")!.execute("tool-call", params, undefined, undefined, context),
    async [Symbol.asyncDispose]() {
      await emit("session_shutdown");
    },
  };
}

async function expectFailure(operation: Promise<unknown>, message: RegExp) {
  const error = await operation.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: expect.stringMatching(message) });
}

async function installWorkflow() {
  const source = `export default {
		id: "factory.new-project", version: "1.0.0", input: {type: "object"}, output: {type: "object"},
		async run(ctx, input) {
			if (input.entry && (input.entry.kind !== "rough-idea" || input.entry.value !== "build it")) {
				throw new Error("unexpected factory entry");
			}
			if (input.fail) throw new Error("review failed");
			if (input.approval) return ctx.breakpoint("review", { required: true });
			if (input.until) await ctx.sleep("wait", input.until);
			if (input.child) return ctx.subprocess("phase/review/child", "factory.review", {});
			return ctx.task("phase/review/request", { request: "review the plan" });
		},
	};
	export const review = {
		id: "factory.review", version: "1.0.0", maxturns: 2, input: {type: "object"}, output: {type: "object"},
		run: (ctx) => ctx.task("phase/review/request", { request: "review the plan" }),
	};`;
  await Bun.write(join(workspace, "workflow.mjs"), source);
  await Bun.write(
    join(workspace, "omnipotence.blueprint.json"),
    JSON.stringify({
      schema: 1,
      name: "fixture",
      version: "1.0.0",
      engine: ">=1.0.0",
      processes: [
        { id: "factory.new-project", entry: "workflow.mjs" },
        { id: "factory.review", entry: "workflow.mjs", export: "review" },
      ],
      hooks: [],
      files: { "workflow.mjs": new Bun.CryptoHasher("sha256").update(source).digest("hex") },
      migrations: [],
    }),
  );
  const store = createStore({ path: join(workspace, "state", "omnipotence.sqlite") });
  try {
    createBlueprints({
      store,
      installRoot: join(workspace, "state", "blueprints"),
      engineVersion: "3.0.0",
    }).install(workspace);
  } finally {
    store.close();
  }
}

test("omp receives the documented commands, session hooks, and required result-tool fields", async () => {
  await using omp = host();
  expect([...omp.commands.keys()].sort()).toEqual([
    "factory",
    "omnipotence",
    "omnipotence-forever",
    "omnipotence-plan",
    "omnipotence-resume",
    "omnipotence-status",
    "omnipotence-stop",
    "omnipotence-yolo",
  ]);
  expect([...omp.hooks.keys()]).toEqual(
    expect.arrayContaining([
      "session_start",
      "session_switch",
      "session_branch",
      "session_shutdown",
    ]),
  );
  expect(omp.tools.get("omnipotence_result")?.parameters).toMatchObject({
    required: expect.arrayContaining([
      "rootrunid",
      "runid",
      "effectid",
      "fence",
      "inputhash",
      "status",
    ]),
    properties: { status: { enum: ["ok", "error", "uncertain", "cancelled"] } },
  });
});

test("start rejects a newline inside a JSON string instead of rewriting it", async () => {
  await using omp = host();
  await expectFailure(
    omp.command("omnipotence", 'factory.new-project {"note":"two\nlines"}'),
    /invalid json/u,
  );
});

test("factory requires an explicit target", async () => {
  await using omp = host();
  await expectFailure(omp.command("factory"), /\/factory needs a target/u);
});

test("factory preview plans a rough idea without scheduling an external turn", async () => {
  await installWorkflow();
  await using omp = host();
  await omp.emit("session_start");
  await omp.command("factory", "--preview --idea build it");
  expect(omp.statuses.at(-1)).toEqual(["omnipotence", `𓂀 ${basename(workspace)} · done`]);
  expect(omp.messages).toEqual([]);
});

test("omp schedules one hidden turn and blocks stopping; the result tool rejects bad posts and deduplicates repeats", async () => {
  await installWorkflow();
  await using omp = host();
  await omp.emit("session_start");
  const root = join(workspace, "review-project");
  await omp.command(
    "omnipotence",
    `factory.new-project {\n"projectRoot": ${JSON.stringify(root)}, "child": true\n}`,
  );
  expect(omp.statuses.at(-1)).toEqual(["omnipotence", "𓂀 review-project · review · working"]);
  expect(omp.messages).toHaveLength(1);
  const [message, options] = omp.messages[0];
  expect(message).toMatchObject({ display: false });
  expect(options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
  const details = typeof message === "string" ? undefined : message.details;
  if (!details || typeof details !== "object" || !("runid" in details))
    throw new Error("hidden turn has no run id");
  const rootRunId = String(details.runid);
  const content = typeof message === "object" ? message.content : message;
  if (typeof content !== "string") throw new Error("expected hidden turn text");
  const lines = content.split("\n");
  const effects: {
    runid: string;
    effectid: string;
    fence: number;
    inputhash: string;
    [field: string]: unknown;
  }[] = JSON.parse(lines.at(-1) ?? "null");
  expect(effects).toEqual([
    {
      runid: expect.any(String),
      effectid: expect.any(String),
      fence: expect.any(Number),
      inputhash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      key: "phase/review/request",
      kind: "task",
      input: { request: "review the plan" },
    },
  ]);
  const { runid: runId, effectid: effectId, fence, inputhash: inputHash } = effects[0];
  expect(runId).not.toBe(rootRunId);
  expect(lines.filter((line) => line.startsWith("turn budget"))).toEqual([
    `turn budget of run ${rootRunId}: 1 of 64 turns used; it blocks after turn 64 until the user resumes it with /omnipotence-resume.`,
    `turn budget of child run ${runId}: 1 of 2 turns used; it blocks after turn 2.`,
  ]);
  const missing = await omp.stop();
  expect(missing).toEqual({ decision: "block", reason: expect.stringContaining(effectId) });
  expect(await omp.stop({ stop_hook_active: true })).toBeUndefined();
  expect(omp.messages).toHaveLength(1);

  const post = {
    rootrunid: rootRunId,
    runid: runId,
    effectid: effectId,
    fence,
    inputhash: inputHash,
    status: "ok",
    value: { approved: true },
  };
  await expectFailure(
    omp.post({ ...post, rootrunid: "other-run" }),
    /does not match this session/u,
  );
  await expectFailure(omp.post({ ...post, fence: fence + 1 }), /stale .*fence/u);
  await expectFailure(omp.post({ ...post, status: "skipped" }), /unsupported status/u);
  const results = await Promise.all([omp.post(post), omp.post(post)]);
  const effect = { id: effectId, status: "resolved_ok", value: { approved: true } };
  const expected = [
    { status: "committed", effect },
    { status: "duplicate", effect },
  ];
  expect(
    results.map(({ content }) =>
      JSON.parse(content.find((item) => item.type === "text")?.text ?? "null"),
    ),
  ).toMatchObject(expected);
  expect(results.map(({ details }) => details)).toMatchObject(expected);
  expect(await omp.stop()).toBeUndefined();
  expect(omp.messages).toHaveLength(1);
});

test("shutdown releases the stop decision and recovery blocks on dispatched work instead of resending it", async () => {
  await installWorkflow();
  await using original = host();
  await original.emit("session_start");
  await original.command("omnipotence", "factory.new-project");
  expect(await original.stop()).toMatchObject({ decision: "block" });
  await original.emit("session_shutdown");
  expect(await original.stop()).toBeUndefined();

  await using reopened = host();
  await reopened.emit("session_start");
  const decision = await reopened.stop();
  expect(decision).toEqual({
    decision: "block",
    reason: expect.stringMatching(/^effect \S+ outcome is uncertain$/u),
  });
  expect(reopened.messages).toEqual([]);
  await reopened.command("omnipotence-stop", "user stopped review");
  expect(reopened.notifications.at(-1)).toEqual(["factory.new-project · paused", "info"]);
  expect(await reopened.stop()).toBeUndefined();
});

test("a failed hidden send blocks factory without claiming dispatch; another session and the stuck one can start fresh", async () => {
  await installWorkflow();
  let refuseSend = true;
  await using original = host("original-session", () => {
    if (refuseSend) throw new Error("host cannot schedule");
  });
  await original.emit("session_start");
  await expectFailure(original.command("factory", "--idea build it"), /host cannot schedule/u);
  expect(await original.stop()).toEqual({
    decision: "block",
    reason: "hidden-turn scheduling failed: host cannot schedule",
  });

  const dbPath = process.env.OMNIPOTENCE_DB;
  if (!dbPath) throw new Error("test workspace database path is missing");
  const store = createStore({ path: dbPath, readonly: true });
  let blockedRunId: string;
  try {
    const run = store.findActiveRunByInput("projectRoot", workspace);
    if (!run) throw new Error("expected a blocked project run");
    blockedRunId = run.id;
    expect(store.listEffects(blockedRunId)).toMatchObject([
      { key: "phase/review/request", status: "requested", dispatchingat: null, dispatchedat: null },
    ]);
  } finally {
    store.close();
  }

  await using fresh = host("fresh-session");
  await fresh.emit("session_start");
  await fresh.command("factory", "--idea build it");
  expect(fresh.notifications.at(-1)).toEqual([
    expect.stringContaining("/factory --fresh --idea build it"),
    "info",
  ]);
  expect(fresh.messages).toEqual([]);
  await fresh.command("factory", "--fresh --idea build it");
  expect(fresh.messages).toHaveLength(1);
  const [message] = fresh.messages[0];
  const details = typeof message === "string" ? undefined : message.details;
  if (!details || typeof details !== "object" || !("runid" in details))
    throw new Error("hidden turn has no run id");
  expect(typeof details.runid).toBe("string");
  expect(details.runid).not.toBe(blockedRunId);
  expect(fresh.statuses.at(-1)).toEqual([
    "omnipotence",
    `𓂀 ${basename(workspace)} · review · working`,
  ]);

  refuseSend = false;
  await original.command("factory", "--fresh --idea build it");
  expect(original.messages).toHaveLength(1);
  const after = createStore({ path: dbPath, readonly: true });
  try {
    expect(after.getRun(blockedRunId)).toMatchObject({ status: "blocked", sessionid: null });
    expect(after.getSessionRun("original-session")).toMatchObject({ status: "waiting_effect" });
  } finally {
    after.close();
  }
});

test("status tells the user when a run failed or is waiting for their decision", async () => {
  await installWorkflow();
  await using omp = host();
  await omp.emit("session_start");
  await omp.command("omnipotence", 'factory.new-project {"fail":true}');
  expect(omp.statuses.at(-1)).toEqual(["omnipotence", "𓂀 factory.new-project · failed"]);
  await omp.command("omnipotence", 'factory.new-project {"approval":true}');
  expect(omp.statuses.at(-1)).toEqual(["omnipotence", "𓂀 factory.new-project · your turn"]);
});

test("shutdown drains an accepted command and rejects later commands", async () => {
  await using omp = host();
  const accepted = omp.command("omnipotence-status");
  const shutdown = omp.emit("session_shutdown");
  await expectFailure(omp.command("omnipotence-status"), /is shut down/u);
  await Promise.all([accepted, shutdown]);
  expect(omp.notifications).toEqual([["no active omnipotence run", "info"]]);
});

test("sleep schedules the next external effect at the deadline, not before", async () => {
  await installWorkflow();
  jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
  try {
    await using omp = host();
    await omp.emit("session_start");
    await omp.command("omnipotence", 'factory.new-project {"until":"2030-01-01T00:00:00.100Z"}');
    jest.advanceTimersByTime(99);
    await omp.command("omnipotence-status");
    expect(omp.messages).toEqual([]);
    jest.advanceTimersByTime(1);
    // The status command queues behind the timer's result post without advancing the run itself.
    await omp.command("omnipotence-status");
    expect(omp.messages).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

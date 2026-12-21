// The omp extension: the omnipotence commands, the omnipotence_result tool and the session
// lifecycle, built from injected modules over one store and one `OmnipotenceHost`.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename } from "node:path";
import type {
  JsonValue,
  OmnipotenceModules,
  OrchestrationMode,
  Profiles,
  RegisterOmnipotence,
  Store,
} from "./contract.ts";
import { errorMessage } from "./errors.ts";
import { OmnipotenceHost, sessionIdOf } from "./host.ts";
import type { HostContext } from "./host.ts";
import {
  emptyProfile,
  jsonValueOf,
  objectRecord,
  parseJson,
  stableJson,
  stringField,
} from "./schema.ts";

interface ResultParams {
  rootrunid: string;
  runid: string;
  effectid: string;
  fence: number;
  inputhash: string;
  status: "ok" | "error" | "uncertain" | "cancelled";
  value: JsonValue;
  error: JsonValue;
}

const resultParameters = {
  type: "object",
  additionalProperties: false,
  required: ["rootrunid", "runid", "effectid", "fence", "inputhash", "status"],
  properties: {
    rootrunid: { type: "string" },
    runid: { type: "string" },
    effectid: { type: "string" },
    fence: { type: "integer", minimum: 1 },
    inputhash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    status: { type: "string", enum: ["ok", "error", "uncertain", "cancelled"] },
    value: {},
    error: {},
  },
};

function resultInput(value: unknown): ResultParams {
  const record = objectRecord<unknown>(value, "omnipotence result");
  const fence = record.fence;
  if (typeof fence !== "number" || !Number.isInteger(fence) || fence < 1) {
    throw new TypeError("omnipotence result.fence: expected positive integer");
  }
  const status = stringField(record, "status", "omnipotence result");
  if (status !== "ok" && status !== "error" && status !== "uncertain" && status !== "cancelled") {
    throw new TypeError("omnipotence result.status: unsupported status");
  }
  return {
    rootrunid: stringField(record, "rootrunid", "omnipotence result"),
    runid: stringField(record, "runid", "omnipotence result"),
    effectid: stringField(record, "effectid", "omnipotence result"),
    fence,
    inputhash: stringField(record, "inputhash", "omnipotence result"),
    status,
    value:
      record.value === undefined ? null : jsonValueOf(record.value, "omnipotence result.value"),
    error:
      record.error === undefined ? null : jsonValueOf(record.error, "omnipotence result.error"),
  };
}

function commandInput(args: string, command: string): { processid: string; input: JsonValue } {
  const text = args.trim();
  const separator = text.search(/\s/u);
  const processid = separator < 0 ? text : text.slice(0, separator);
  if (!processid) throw new Error(`usage: /${command} <process-id> [json-input]`);
  const json = separator < 0 ? "{}" : text.slice(separator).trim() || "{}";
  return { processid, input: parseJson(json, "omnipotence input") };
}

export const registerOmnipotence: RegisterOmnipotence = (pi, modules) => {
  const store = modules.createStore({ path: modules.settings.databasePath });
  try {
    const host = new OmnipotenceHost(pi, store, modules);
    const profiles = modules.createProfiles({ store });
    registerStartCommands(pi, host, profiles);
    registerFactory(pi, host, store, profiles, modules);
    registerRunCommands(pi, host, store);
    registerResultTool(pi, host, store);
    const recover = (_event: unknown, context: HostContext): Promise<void> => host.recover(context);
    pi.on("session_start", recover);
    pi.on("session_switch", recover);
    pi.on("session_branch", recover);
    pi.on("session_shutdown", () => host.shutdown());
  } catch (error) {
    store.close();
    throw error;
  }
};

function registerStartCommands(pi: ExtensionAPI, host: OmnipotenceHost, profiles: Profiles): void {
  const startCommand =
    (command: string, mode: OrchestrationMode) => (args: string, context: HostContext) =>
      host.serialize(async () => {
        await host.ensureLoaded();
        const request = commandInput(args, command);
        const result = await host.engine.start(
          host.engine.prepare(
            { ...request, sessionid: sessionIdOf(context), mode, cwd: context.cwd },
            (defaults) => profiles.snapshot(context.cwd, defaults, emptyProfile()),
          ),
        );
        host.present(context, result);
      });

  pi.registerCommand("omnipotence", {
    description: "start one native orchestration run",
    handler: startCommand("omnipotence", "babysit"),
  });
  for (const mode of ["plan", "yolo"] as const) {
    const command = `omnipotence-${mode}`;
    pi.registerCommand(command, {
      description: `start one native ${mode} run`,
      handler: startCommand(command, mode),
    });
  }
  pi.registerCommand("omnipotence-forever", {
    description: "start one unbounded native orchestration run",
    handler: startCommand("omnipotence-forever", "forever"),
  });
}

function registerFactory(
  pi: ExtensionAPI,
  host: OmnipotenceHost,
  store: Store,
  profiles: Profiles,
  modules: OmnipotenceModules,
): void {
  const { factoryCommand, statusLine } = modules;
  pi.registerCommand("factory", {
    description:
      "start or continue the factory workflow: /factory <plan-file | project-folder> or /factory --idea <your idea>",
    handler: (args: string, context: HostContext) =>
      host.serialize(async () => {
        await host.ensureLoaded();
        const { preview, fresh, idea, target } = factoryCommand.flags(args);
        const request = factoryCommand.request(context.cwd, target, idea);
        const sessionId = sessionIdOf(context);
        const existing = fresh
          ? null
          : store.findActiveRunByInput("projectRoot", request.projectroot);
        if (existing?.status === "blocked") {
          host.say(
            context,
            `${statusLine.runLabel(existing)} is stuck: ${existing.blockedreason ?? "blocked"}. run /factory --fresh ${idea ? "--idea " : ""}${target} to start a new run; the stuck run stays as it is.`,
          );
          host.showStatus(context, existing);
          return;
        }
        if (existing) {
          if (existing.sessionid !== sessionId) store.bindSession(sessionId, existing.id, true);
          const resumed = await host.engine.resume(existing.id);
          host.present(context, resumed, "continuing");
          return;
        }
        const entry: Record<string, string> = { kind: request.entry.kind };
        if (request.entry.value !== undefined) entry.value = request.entry.value;
        const input = host.engine.prepare(
          {
            processid: factoryCommand.processId,
            sessionid: sessionId,
            mode: preview ? "plan" : "babysit",
            input: jsonValueOf({ projectRoot: request.projectroot, entry }, "factory input"),
            cwd: context.cwd,
          },
          (defaults) => profiles.snapshot(context.cwd, defaults, emptyProfile()),
        );
        // the store detaches the old run and creates the new one in one transaction, so a refused start keeps
        // the binding. a run of another project is not named here, so the occupied session refuses the start.
        const held = fresh ? store.getSessionRun(sessionId) : null;
        const heldInput = held?.input;
        const sameProject =
          heldInput &&
          typeof heldInput === "object" &&
          !Array.isArray(heldInput) &&
          heldInput.projectRoot === request.projectroot;
        const result = await host.engine.start({
          ...input,
          detachrunid: sameProject ? held?.id : undefined,
        });
        host.present(context, result, `${request.entry.kind} · ${basename(request.projectroot)}`);
      }),
  });
}

function registerRunCommands(pi: ExtensionAPI, host: OmnipotenceHost, store: Store): void {
  pi.registerCommand("omnipotence-resume", {
    description: "resume the active native orchestration run",
    handler: (args: string, context: HostContext) =>
      host.serialize(async () => {
        await host.ensureLoaded();
        const run = store.getSessionRun(sessionIdOf(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        const text = args.trim();
        const result = await host.engine.resume(
          run.id,
          text ? parseJson(text, "resume input") : undefined,
        );
        host.present(context, result);
      }),
  });
  pi.registerCommand("omnipotence-status", {
    description: "show the active native orchestration run",
    handler: (_args: unknown, context: HostContext) =>
      host.serialize(() => {
        host.announce(context, store.getSessionRun(sessionIdOf(context)));
      }),
  });
  pi.registerCommand("omnipotence-stop", {
    description: "halt the active native orchestration run",
    handler: (args: string, context: HostContext) =>
      host.serialize(async () => {
        try {
          await host.ensureLoaded();
        } catch (error) {
          const notice = `omnipotence blueprint loading failed: ${errorMessage(error)}; halting anyway; run_halted hooks from unloaded blueprints are skipped`;
          console.error(notice);
          host.say(context, notice);
        }
        const run = store.getSessionRun(sessionIdOf(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        const reason = args.trim() || "halted by user";
        const halted = await host.engine.halt(run.id, reason);
        if (host.stale(halted)) return;
        host.recordStatus(halted.run);
        host.announce(context, halted.run);
      }),
  });
}

function registerResultTool(pi: ExtensionAPI, host: OmnipotenceHost, store: Store): void {
  pi.registerTool({
    name: "omnipotence_result",
    label: "omnipotence result",
    description: "post one committed effect result to the active native orchestration run",
    parameters: resultParameters,
    execute: (_callId, params, _signal, _onUpdate, context) =>
      host.serialize(async () => {
        await host.ensureLoaded();
        const post = resultInput(params);
        const run = store.getSessionRun(sessionIdOf(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        if (run.id !== post.rootrunid) {
          throw new Error(
            `omnipotence result root run ${post.rootrunid} does not match this session's active run ${run.id}`,
          );
        }
        const result = await host.engine.commitEffect(post);
        host.appendState(result.run, `effect_${result.status}`);
        return {
          content: [{ type: "text", text: stableJson(result) }],
          details: result,
        };
      }),
  });
}

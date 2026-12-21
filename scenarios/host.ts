import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import * as zod from "@oh-my-pi/omptype/zod";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { blueprintManifest, blueprintSources } from "../omnipotence/fixtures.ts";

export const packageRoot = resolve(import.meta.dir, "..");

type Bin = "gate-checker" | "omnipotence" | "ncm" | "nikos-advisor";
type Manifest = { bin: Record<Bin, string>; files: string[]; omp: { extensions: string[] } };
type Command = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type HookResult = Record<string, unknown>;
type Handler = (
  event: Record<string, unknown>,
  context: ExtensionContext,
) => HookResult | void | Promise<HookResult | void>;

export function readManifest(): Manifest {
  return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
}

export function runChild(args: string[], cwd: string, input?: string) {
  const result = Bun.spawnSync(args, {
    cwd,
    env: process.env,
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

export function runBin(name: Bin, cwd: string, ...args: string[]) {
  return runChild([process.execPath, join(packageRoot, readManifest().bin[name]), ...args], cwd);
}

export function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function statePath(key: string): string {
  const path = process.env[key];
  if (!path) throw new Error(`scenario requires an isolated ${key}`);
  return path;
}

export function git(cwd: string, ...args: string[]) {
  const result = runChild(["git", ...args], cwd);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

export function createRepo(root: string) {
  const cwd = join(root, "repo");
  write(join(cwd, "src/a.txt"), "one\n");
  git(cwd, "init", "-q");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "initial");
  return cwd;
}

export function configureGate(level: "med" | "off") {
  delete process.env.OMP_GATES_LEVEL;
  delete process.env.OMP_COMPLEXITY_CMD;
  write(statePath("OMP_GATE_CONFIG"), JSON.stringify({ level, verify: {} }) + "\n");
}

export function writeBlueprint(root: string) {
  const source = join(root, "blueprint-source");
  for (const [name, contents] of Object.entries(blueprintSources))
    write(join(source, name), contents);
  write(join(source, "omnipotence.blueprint.json"), JSON.stringify(blueprintManifest) + "\n");
  return source;
}

/** The pinned models the reasoning locks look up: one with omp's usual five levels, one with `minimal` too. */
const fiveLevels = ["low", "medium", "high", "xhigh", "max"];
const pinnedModels: Record<string, unknown> = {
  "fixture/five:xhigh": { reasoning: true, thinking: { efforts: fiveLevels } },
  "fixture/six:xhigh": { reasoning: true, thinking: { efforts: ["minimal", ...fiveLevels] } },
};
const pins = { task: "fixture/five:xhigh", librarian: "fixture/six:xhigh" };

/** A host lifecycle per synthetic session; an empty result lets subsequent handlers run. */
export async function loadHost(cwd: string, sessionId: string, activeTools: string[] = []) {
  const handlers = new Map<string, Handler[]>();
  const bus = new Map<string, Set<(data: unknown) => void>>();
  const commands = new Map<string, Command>();
  const tools = new Map<string, Tool>();
  const branch: unknown[] = [];
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const notices: { message: string; level: string }[] = [];
  const statuses = new Map<string, string | undefined>();
  const context = {
    cwd,
    hasUI: true,
    isIdle: () => true,
    abort: () => {
      throw new Error("unexpected scenario abort");
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(cwd, "session.jsonl"),
      getBranch: () => branch,
    },
    models: { list: () => [], resolve: (spec: string) => pinnedModels[spec] },
    ui: {
      notify: (message: string, level: string) => notices.push({ message, level }),
      setStatus: (key: string, text?: string) => statuses.set(key, text),
    },
  } as unknown as Parameters<Command>[1];
  const events = {
    on(name: string, fn: (data: unknown) => void) {
      let listeners = bus.get(name);
      if (!listeners) bus.set(name, (listeners = new Set()));
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(name: string, data: unknown) {
      for (const fn of bus.get(name) ?? []) fn(data);
    },
  };
  const api = {
    zod,
    logger: { warn: () => undefined },
    on(name: string, fn: Handler) {
      const registered = handlers.get(name);
      if (registered) registered.push(fn);
      else handlers.set(name, [fn]);
    },
    registerCommand: (name: string, command: { handler: Command }) =>
      commands.set(name, command.handler),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    appendEntry: (customType: string, data: unknown) =>
      branch.push({ type: "custom", customType, data }),
    sendMessage: (...args: Parameters<ExtensionAPI["sendMessage"]>) => messages.push(args),
    getActiveTools: () => activeTools,
    events,
    pi: { settings: { getGlobalSettings: () => ({ task: { agentModelOverrides: pins } }) } },
  } as unknown as ExtensionAPI;

  const emit = async (name: string, payload: Record<string, unknown> = {}) => {
    let event = { type: name, ...payload };
    let result: HookResult | undefined;
    for (const fn of handlers.get(name) ?? []) {
      const reply = await fn(event, context);
      if (!reply) continue;
      result = { ...result, ...reply };
      if (name === "tool_call" && reply.block) break;
      event = { ...event, ...reply };
    }
    return result;
  };

  try {
    // The package manifest selects the public wiring, which changes at ligation.
    for (const entry of readManifest().omp.extensions) {
      const { default: install } = await import(pathToFileURL(resolve(packageRoot, entry)).href);
      await install(api);
    }
  } catch (error) {
    await emit("session_shutdown");
    throw error;
  }

  return {
    emit,
    publish: (name: string, data: unknown) => events.emit(name, data),
    command: (name: string, args = "") => commands.get(name)!(args, context),
    tool: (name: string, params: Record<string, unknown>) =>
      tools.get(name)!.execute(name, params, undefined, undefined, context),
    stop(text: string) {
      branch.push({ type: "message", message: { role: "assistant", content: text } });
      return emit("session_stop");
    },
    messages,
    notices,
    statuses,
    async [Symbol.asyncDispose]() {
      await emit("session_shutdown");
    },
  };
}

export function reportUnmanifestedEdit(host: { publish(name: string, data: unknown): void }) {
  return host.publish("task:subagent:event", {
    id: "fixture-worker",
    event: {
      type: "message_end",
      message: { role: "assistant", content: "Modified `src/a.txt`." },
    },
  });
}
